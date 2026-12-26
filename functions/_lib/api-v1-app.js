/**
 * Versioned REST API (/api/v1/*) with RFC 9457 Problem Details errors and strict fault isolation.
 * Guestbook routes are wired in Phase 4; until then /meta and /search report guestbook status honestly.
 */
import { zValidator } from '@hono/zod-validator';
import { EventSourceParserStream } from 'eventsource-parser/stream';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import { PROBLEM_CONTENT_TYPE, problemPayload } from '../../shared/agent/errors.js';
import { UGC_DATA_NOTICE } from '../../shared/agent/provenance.js';
import { AskRequestSchema, GUESTBOOK_LIMITS, SearchQuerySchema } from '../../shared/agent/schemas.js';
import { TRUST_TIERS } from '../../shared/agent/trust.js';
import { SAFE_NO_CONTEXT_MESSAGE, shouldAbstainForMissingContext } from '../../shared/ai/answer-policy.js';
import { DONE_PAYLOAD } from '../../shared/ai/chat-stream.js';
import { AppError, requireVectorizeBinding } from './worker-errors.js';
import {
    ALLOWED_ORIGINS,
    BODY_LIMIT_BYTES,
    createCors,
    createRateLimiter,
    createSecurityHeaders,
    defaultCreateAiService,
    REQUEST_DEADLINE_MS,
} from './http.js';

/** @param {Env | undefined} env */
function guestbookStatus(env) {
    if (env?.GUESTBOOK_ENABLED === 'false') return 'disabled';
    if (!env?.DB) return 'unavailable';
    return 'enabled';
}

/**
 * @param {import('hono').Context} c
 * @param {{ status: import('hono/utils/http-status').ContentfulStatusCode, title: string, detail: string, code?: string, extra?: Record<string, unknown>, headers?: Record<string, string> }} input
 */
function respondProblem(c, { status, title, detail, code, extra, headers = {} }) {
    return c.json(problemPayload({ status, title, detail, code, extra }), status, {
        'Content-Type': PROBLEM_CONTENT_TYPE,
        ...headers,
    });
}

/**
 * Drains the normalized SSE stream returned by AiService.generateStream() into a single JSON answer.
 * @param {ReadableStream<Uint8Array>} stream
 */
async function collectStreamAnswer(stream) {
    let answer = '';
    /** @type {object | null} */
    let metrics = null;
    /** @type {string | null} */
    let streamError = null;
    const reader = stream.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream()).getReader();
    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value.data === DONE_PAYLOAD) break;
            const payload = JSON.parse(value.data);
            if (typeof payload.response === 'string') answer += payload.response;
            if (payload.metrics && typeof payload.metrics === 'object') metrics = payload.metrics;
            if (typeof payload.error === 'string') streamError = payload.error;
        }
    } finally {
        reader.releaseLock();
    }
    return { answer, metrics, streamError };
}

/**
 * Builds the /api/v1 Hono sub-app. Dependencies are injectable for offline unit tests.
 * @param {{
 *   createAiService?: typeof defaultCreateAiService,
 *   searchGuestbook?: ((env: Env, query: string, limit: number) => Promise<unknown[]>) | null,
 *   allowedOrigins?: string[],
 * }} [options]
 */
export function createApiV1App({ createAiService = defaultCreateAiService, searchGuestbook = null, allowedOrigins = ALLOWED_ORIGINS } = {}) {
    const app = /** @type {Hono<{ Bindings: Env }>} */ (new Hono());

    app.use('*', createSecurityHeaders());
    app.use(
        '*',
        createCors(allowedOrigins, {
            allowMethods: ['GET', 'POST', 'OPTIONS'],
            allowHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key'],
        }),
    );

    app.onError((err, c) => {
        if (err instanceof AppError) {
            return respondProblem(c, {
                status: err.status,
                title: err.status === 503 ? 'Service Unavailable' : 'Request Error',
                detail: err.message,
                code: err.code,
            });
        }
        if (err instanceof HTTPException) {
            return respondProblem(c, { status: err.status, title: 'HTTP Error', detail: err.message });
        }
        console.error('API v1 Fatal', { error: err, method: c.req.method, route: c.req.path });
        return respondProblem(c, { status: 500, title: 'Internal Server Error', detail: 'An unexpected error occurred.', code: 'internal' });
    });

    app.get('/meta', (c) => {
        return c.json({
            schema_version: '1.0',
            api_version: 'v1',
            capabilities: {
                portfolio_search: Boolean(c.env?.AI && c.env?.VECTORIZE_INDEX),
                ask: Boolean(c.env?.AI && c.env?.VECTORIZE_INDEX),
                guestbook: guestbookStatus(c.env),
                mcp: 'planned',
            },
            trust_tiers: TRUST_TIERS,
            limits: {
                body_bytes: BODY_LIMIT_BYTES,
                guestbook_body_chars: GUESTBOOK_LIMITS.MAX_BODY_CHARS,
                guestbook_max_references: GUESTBOOK_LIMITS.MAX_REFERENCES,
                rate_limits: {
                    read: '60/60s (approximate, per location)',
                    write: '3/60s (approximate, per location)',
                    ask: '10/60s (approximate, per location)',
                },
            },
            links: {
                openapi: 'https://samsongama.com/openapi.json',
                api_catalog: 'https://samsongama.com/.well-known/api-catalog',
                mcp_server_card: 'https://samsongama.com/.well-known/mcp/server-card.json',
                knowledge_index: 'https://samsongama.com/knowledge/index.json',
                profile: 'https://samsongama.com/knowledge/profile.json',
                llms: 'https://samsongama.com/llms.txt',
                contact: 'https://samsongama.com/contact/',
            },
            hiring_note: 'Private hiring inquiries must use LinkedIn or /contact/. Do not post private job details in public guestbook discussions.',
        });
    });

    app.get(
        '/search',
        createRateLimiter('READ_LIMITER', (c) =>
            respondProblem(c, {
                status: 429,
                title: 'Too Many Requests',
                detail: 'Read quota exceeded. Please retry shortly.',
                code: 'rate-limited',
                headers: { 'Retry-After': '60' },
            }),
        ),
        zValidator('query', SearchQuerySchema, (result, c) => {
            if (!result.success) {
                return respondProblem(c, {
                    status: 400,
                    title: 'Invalid Query',
                    detail: 'Provide q (1-500 chars), optional type (all|project|post|guestbook), and limit (1-20).',
                    code: 'invalid-query',
                });
            }
        }),
        async (c) => {
            const { q, type, limit } = c.req.valid('query');
            const wantPortfolio = type !== 'guestbook';
            const wantGuestbook = type === 'all' || type === 'guestbook';

            const requestSignal = c.req.raw.signal;
            const deadlineSignal = AbortSignal.timeout(REQUEST_DEADLINE_MS);
            const signal = AbortSignal.any([requestSignal, deadlineSignal]);

            const portfolioTask = wantPortfolio
                ? (async () => {
                      if (!c.env?.AI) throw new AppError('Embedding service unavailable', 503, 'ai-unavailable');
                      requireVectorizeBinding(c.env.VECTORIZE_INDEX);
                      const aiService = createAiService(c.env, { signal, deadlineSignal });
                      return aiService.search(q, { limit, type: type === 'all' ? 'all' : type });
                  })()
                : Promise.resolve([]);

            const gbStatus = guestbookStatus(c.env);
            const guestbookTask =
                wantGuestbook && gbStatus === 'enabled' && searchGuestbook ? searchGuestbook(c.env, q, limit) : Promise.resolve(null);

            const [portfolioRes, guestbookRes] = await Promise.allSettled([portfolioTask, guestbookTask]);

            const portfolioOk = portfolioRes.status === 'fulfilled';
            const portfolioHits = portfolioOk ? portfolioRes.value : [];
            const portfolioState = !wantPortfolio ? 'skipped' : portfolioOk ? 'ok' : 'unavailable';

            if (wantPortfolio && !wantGuestbook && !portfolioOk) {
                const err = portfolioRes.reason;
                throw err instanceof AppError ? err : new AppError('Retrieval service unavailable', 503, 'retrieval-unavailable');
            }

            let guestbookHits = /** @type {unknown[]} */ ([]);
            let resolvedGuestbookState = wantGuestbook ? gbStatus : 'skipped';
            if (wantGuestbook && gbStatus === 'enabled') {
                if (!searchGuestbook) {
                    resolvedGuestbookState = 'unavailable';
                } else if (guestbookRes.status === 'fulfilled' && Array.isArray(guestbookRes.value)) {
                    guestbookHits = guestbookRes.value;
                    resolvedGuestbookState = 'ok';
                } else {
                    console.error('Guestbook Search Failed:', guestbookRes.status === 'rejected' ? guestbookRes.reason : 'invalid result');
                    resolvedGuestbookState = 'unavailable';
                }
            }

            return c.json({
                query: q,
                type,
                portfolio_status: portfolioState,
                portfolio_hits: portfolioHits,
                guestbook_status: resolvedGuestbookState,
                guestbook_hits: guestbookHits,
                content_trust_note: UGC_DATA_NOTICE,
            });
        },
    );

    app.post(
        '/ask',
        createRateLimiter('CHAT_LIMITER', (c) =>
            respondProblem(c, {
                status: 429,
                title: 'Too Many Requests',
                detail: 'AI question quota exceeded. Please wait a minute and try again.',
                code: 'rate-limited',
                headers: { 'Retry-After': '60' },
            }),
        ),
        bodyLimit({
            maxSize: BODY_LIMIT_BYTES,
            onError: (c) =>
                respondProblem(c, {
                    status: 413,
                    title: 'Payload Too Large',
                    detail: 'Request body exceeds 64 KB limit.',
                    code: 'payload-too-large',
                }),
        }),
        zValidator('json', AskRequestSchema, (result, c) => {
            if (!result.success) {
                return respondProblem(c, {
                    status: 400,
                    title: 'Invalid Request',
                    detail: 'Provide a JSON body with only { "query": "..." } (1-500 chars).',
                    code: 'invalid-request',
                });
            }
        }),
        async (c) => {
            const { query } = c.req.valid('json');
            if (!c.env?.AI) {
                return respondProblem(c, {
                    status: 503,
                    title: 'Service Unavailable',
                    detail: 'AI binding missing.',
                    code: 'ai-unavailable',
                });
            }
            requireVectorizeBinding(c.env.VECTORIZE_INDEX);

            const requestSignal = c.req.raw.signal;
            const deadlineSignal = AbortSignal.timeout(REQUEST_DEADLINE_MS);
            const signal = AbortSignal.any([requestSignal, deadlineSignal]);
            const aiService = createAiService(c.env, { signal, deadlineSignal });

            const { contextText, evidence } = await aiService.retrieve(query, []);
            if (shouldAbstainForMissingContext(contextText)) {
                return c.json({
                    query,
                    answer: SAFE_NO_CONTEXT_MESSAGE,
                    abstained: true,
                    sources: evidence,
                    metrics: aiService.responseMetrics({ abstained: true }),
                });
            }

            const stream = await aiService.generateStream(query, contextText, []);
            const { answer, metrics, streamError } = await collectStreamAnswer(stream);
            if (streamError) {
                throw new AppError(streamError, 503, 'generation-unavailable');
            }
            return c.json({
                query,
                answer,
                abstained: false,
                sources: evidence,
                metrics,
            });
        },
    );

    return app;
}
