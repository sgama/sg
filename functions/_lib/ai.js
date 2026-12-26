/**
 * Worker-side RAG pipeline: contextualize -> embed -> search -> expand sections -> assemble context -> generate -> stream.
 * Owns Workers AI/Vectorize calls, metrics timing and retrieval caching. Must not hold prompt text or evidence logic (shared/ai).
 */
import { AI_CONFIG, CONFIG, generationInput, getModel, isValidEmbeddingVector, rewriteSearchQuery } from '../../shared/ai/application.js';
import { buildMessages } from '../../shared/ai/prompts.js';
import { filterByMinScore, isPublicEvidence, retrieveEvidence } from '../../shared/ai/retrieval.js';
import { normalizeChatStream } from '../../shared/ai/chat-stream.js';
import { createResponseMetrics } from '../../shared/ai/response-metrics.js';
import { AppError, requireVectorizeBinding } from './worker-errors.js';
import { isValidRetrievalCachePayload } from './retrieval-cache.js';

/** @typedef {import('../../shared/ai/application.js').ChatMessage} ChatMessage */

/** Keyed by the question as asked plus the history it is read in. */
const retrievalCacheKey = (/** @type {string} */ query, /** @type {ChatMessage[]} */ history) =>
    history.length ? `${query}\u0000${JSON.stringify(history)}` : query;

export class AiService {
    /**
     * @param {Env} env
     * @param {{ retrievalStore?: import('./retrieval-cache.js').RetrievalStore | null, signal?: AbortSignal, deadlineSignal?: AbortSignal }} [options]
     */
    constructor(env, { retrievalStore = null, signal = undefined, deadlineSignal = undefined } = {}) {
        this.ai = env.AI;
        this.vectorize = env.VECTORIZE_INDEX;
        this.namespace = env.AI_CORPUS_NAMESPACE;
        // Options for every model call: AI Gateway routing (analytics, logs, retries) when configured, and the request's
        // abort signal so a closed tab or deadline stops paid rewrite, embedding and generation calls.
        this.runOptions = { ...(env.AI_GATEWAY_ID ? { gateway: { id: env.AI_GATEWAY_ID } } : {}), ...(signal ? { signal } : {}) };
        this.deadlineSignal = deadlineSignal;
        this.model = getModel(env.AI_MODEL);
        this.contextualizationModel = getModel(AI_CONFIG.contextualization.model);
        this.metrics = createResponseMetrics({ model: this.model, rewriteModel: this.contextualizationModel });
        // Optional store (see retrieval-cache.js); null disables retrieval caching.
        this.retrievalStore = retrievalStore;
    }

    /**
     * Runs one upstream step: client aborts and AppErrors pass through, anything else is logged and reported as a 503.
     * @template T
     * @param {string} label
     * @param {string} publicMessage
     * @param {() => Promise<T>} step
     * @returns {Promise<T>}
     */
    async #guard(label, publicMessage, step) {
        try {
            return await step();
        } catch (err) {
            if (err instanceof AppError || this.runOptions.signal?.aborted) throw err;
            console.error(`${label} Failed:`, err);
            throw new AppError(publicMessage, 503);
        }
    }

    /** @param {string} text */
    getEmbeddings(text) {
        return this.#guard('Embedding Generation', 'Embedding service unavailable', async () => {
            const { data } = await this.ai.run(AI_CONFIG.embedding.model, { text: [text] }, this.runOptions);
            const vector = data?.[0];
            if (!isValidEmbeddingVector(vector, AI_CONFIG.embedding.dimensions)) throw new Error('Invalid embedding response');
            return vector;
        });
    }

    /** @param {string} query @param {ChatMessage[]} [history] */
    async contextualizeQuery(query, history = []) {
        if (!history.length) return query;
        const begun = this.metrics.startRewrite();
        return this.#guard('Query Contextualization', 'Query contextualization service unavailable', () =>
            rewriteSearchQuery(query, history, this.contextualizationModel, async (modelId, input) => {
                const response = await this.ai.run(modelId, input, this.runOptions);
                this.metrics.rewrite({ begun, usage: response?.usage });
                return response;
            }),
        );
    }

    /**
     * Retrieval for one question: returns the bounded context and the public evidence it came from.
     * Stateless per call (no evidence kept on the instance); only timings feed the response metrics.
     * @param {string} query
     * @param {ChatMessage[]} [history]
     * @param {(stage: string) => Promise<void> | void} [onProgress]
     */
    async retrieve(query, history = [], onProgress = async () => {}) {
        requireVectorizeBinding(this.vectorize);

        // A hit skips the rewrite call too.
        const cacheQuery = retrievalCacheKey(query, history);
        const cached = this.retrievalStore ? await this.retrievalStore.get(this.namespace, cacheQuery) : null;
        if (isValidRetrievalCachePayload(cached)) {
            this.metrics.resetTiming('retrievalMs');
            await onProgress('search');
            return { contextText: cached.contextText, evidence: cached.evidence.map((item) => ({ ...item })) };
        }

        if (history.length) await onProgress('rewrite');
        const retrievalQuery = await this.contextualizeQuery(query, history);

        const result = await this.#guard('Vector Search', 'Retrieval service unavailable', () =>
            retrieveEvidence({
                retrievalQuery,
                namespace: this.namespace,
                embed: async (text) => {
                    await onProgress('embedding');
                    return this.metrics.time('embeddingMs', () => this.getEmbeddings(text));
                },
                search: async (vector) => {
                    await onProgress('search');
                    return this.metrics.time('retrievalMs', async () => {
                        const results = await this.vectorize.query(vector, {
                            topK: AI_CONFIG.retrieval.topK,
                            returnMetadata: 'all',
                            ...(this.namespace ? { namespace: this.namespace } : {}),
                        });
                        return results.matches;
                    });
                },
                fetchSections: (ids) => this.metrics.time('retrievalMs', () => this.vectorize.getByIds(ids)),
            }),
        );

        // Only non-empty contexts are cached. The store never rejects, so the write cannot fail the request.
        if (this.retrievalStore && result.contextText.trim().length >= CONFIG.ABSTAIN.MIN_CONTEXT_CHARS) {
            await this.retrievalStore.put(this.namespace, cacheQuery, {
                contextText: result.contextText,
                evidence: result.evidence,
            });
        }
        return { contextText: result.contextText, evidence: result.evidence };
    }

    /**
     * Embedding-only semantic search over public pages (no query rewrite, no LLM generation).
     * @param {string} query
     * @param {{ limit?: number, type?: 'all' | 'project' | 'post' }} [options]
     */
    async search(query, { limit = AI_CONFIG.retrieval.topK, type = 'all' } = {}) {
        requireVectorizeBinding(this.vectorize);
        return this.#guard('Vector Search', 'Retrieval service unavailable', async () => {
            const vector = await this.getEmbeddings(query);
            const results = await this.vectorize.query(vector, {
                topK: Math.min(Math.max(limit * 2, limit), 20),
                returnMetadata: 'all',
                ...(this.namespace ? { namespace: this.namespace } : {}),
            });
            const hits = [];
            for (const match of filterByMinScore(Array.isArray(results?.matches) ? results.matches : [])) {
                const metadata = match?.metadata ?? {};
                const excerpt = {
                    title: typeof metadata.title === 'string' ? metadata.title : undefined,
                    url: typeof metadata.url === 'string' ? metadata.url : undefined,
                    section: typeof metadata.section === 'string' ? metadata.section : undefined,
                    text: typeof metadata.text === 'string' ? metadata.text : '',
                };
                if (!isPublicEvidence(excerpt) || !excerpt.text.trim()) continue;
                const url = /** @type {string} */ (excerpt.url);
                const sourceType = url.startsWith('/portfolio/') ? 'project' : url.startsWith('/posts/') ? 'post' : 'page';
                if (type !== 'all' && sourceType !== type) continue;
                hits.push({
                    title: excerpt.title ?? null,
                    url,
                    section: excerpt.section ?? null,
                    excerpt: excerpt.text.slice(0, 400),
                    score: typeof match.score === 'number' ? match.score : null,
                    source_type: sourceType,
                });
                if (hits.length >= limit) break;
            }
            return hits;
        });
    }

    /** @param {{ abstained?: boolean }} [options] */
    responseMetrics(options) {
        return this.metrics.snapshot(options);
    }

    /** @param {string} query @param {string} contextText @param {ChatMessage[]} [history] */
    async generateStream(query, contextText, history = []) {
        const messages = buildMessages(query, contextText, history);
        return this.#guard('Generation', 'Generation service unavailable', async () =>
            normalizeChatStream(await this.ai.run(this.model.id, generationInput(this.model, messages), this.runOptions), {
                onFirstToken: () => this.metrics.firstToken(),
                onUsage: (usage) => this.metrics.generationUsed(usage),
                metrics: () => this.responseMetrics(),
                signal: this.runOptions.signal,
                deadlineSignal: this.deadlineSignal,
            }),
        );
    }
}
