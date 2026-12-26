/**
 * Hono chat HTTP app: request validation, SSE framing and error responses.
 * Must not call models or Vectorize directly; that belongs to AiService.
 */
import { zValidator } from '@hono/zod-validator';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import { streamSSE } from 'hono/streaming';
import { CONFIG } from '../../shared/ai/application.js';
import { SAFE_NO_CONTEXT_MESSAGE, shouldAbstainForMissingContext } from '../../shared/ai/answer-policy.js';
import { AppError, requireVectorizeBinding } from './worker-errors.js';
import { ChatRequestSchema } from './validation.js';
import { isDeadlineAbort } from '../../shared/ai/abort.js';
import { createSseMessageStream, DONE_PAYLOAD } from '../../shared/ai/chat-stream.js';
import {
    ALLOWED_ORIGINS,
    BODY_LIMIT_BYTES,
    createCors,
    createRateLimiter,
    createSecurityHeaders,
    defaultCreateAiService,
    REQUEST_DEADLINE_MS,
} from './http.js';

/** @typedef {import('./ai.js').AiService} AiService */

/**
 * One chat turn: retrieve context, announce evidence, then either abstain or
 * generate. Returns the answer stream. Events leave through `emit`, so the route owns the transport.
 *
 * @param {{ aiService: AiService, query: string, history: import('../../shared/ai/application.js').ChatMessage[], emit: (payload: object) => Promise<void> | void }} turn
 */
async function defaultAnswerChat({ aiService, query, history, emit }) {
    const { contextText, evidence } = await aiService.retrieve(query, history, (stage) => emit({ progress: stage }));
    await emit({ evidence });

    if (shouldAbstainForMissingContext(contextText)) {
        return createSseMessageStream(SAFE_NO_CONTEXT_MESSAGE, aiService.responseMetrics({ abstained: true }));
    }
    await emit({ progress: 'generation' });
    return aiService.generateStream(query, contextText, history);
}

/**
 * Builds the /api/chat app. Every collaborator is injectable, so the route can run with another
 * AI service, cache store, chat flow or origin list without touching the handler.
 */
export function createChatApp({ createAiService = defaultCreateAiService, answerChat = defaultAnswerChat, allowedOrigins = ALLOWED_ORIGINS } = {}) {
    const app = /** @type {Hono<{ Bindings: Env }>} */ (new Hono());

    // Self-contained security headers so direct createChatApp() tests and Worker routing match.
    app.use('*', createSecurityHeaders());

    // AppError and HTTPException messages are already client-safe; anything else is logged and reported as a generic 500.
    app.onError((err, c) => {
        if (err instanceof AppError || err instanceof HTTPException) return c.json({ error: err.message }, err.status);
        console.error('API Fatal', { error: err, method: c.req.method, route: c.req.url, cause: err?.cause });
        return c.json({ error: 'Internal Server Error' }, 500);
    });

    app.use('/api/chat', createCors(allowedOrigins, { allowMethods: ['POST', 'OPTIONS'], allowHeaders: ['Content-Type'] }));

    app.post(
        '/api/chat',
        createRateLimiter('CHAT_LIMITER', (c) => c.json({ error: 'Too many requests. Please wait a minute and try again.' }, 429)),
        bodyLimit({ maxSize: BODY_LIMIT_BYTES, onError: (c) => c.json({ error: 'Request body too large.' }, 413) }),
        zValidator('json', ChatRequestSchema, (result, c) => {
            if (!result.success) return c.json({ error: `Invalid query. Must be a string < ${CONFIG.QUERY.MAX_LENGTH} chars.` }, 400);
        }),
        async (c) => {
            const env = c.env;

            const { query, history } = c.req.valid('json');

            if (!env?.AI) {
                return c.json({ error: 'Service Unavailable: AI binding missing' }, 503);
            }

            // The client disconnecting or the deadline passing aborts every paid model call for this turn.
            const requestSignal = c.req.raw.signal;
            if (requestSignal?.aborted) return new Response('', { status: 200 });
            const deadlineSignal = AbortSignal.timeout(REQUEST_DEADLINE_MS);
            const signal = AbortSignal.any([requestSignal, deadlineSignal]);
            const aiService = createAiService(env, { signal, deadlineSignal });
            requireVectorizeBinding(env.VECTORIZE_INDEX);
            return streamSSE(c, async (sse) => {
                try {
                    const stream = await answerChat({
                        aiService,
                        query,
                        history,
                        emit: (payload) => {
                            if (sse.aborted || signal.aborted) return;
                            return sse.writeSSE({ data: JSON.stringify(payload) });
                        },
                    });
                    await sse.pipe(stream);
                } catch (err) {
                    if (requestSignal.aborted) return;
                    if (!isDeadlineAbort(signal, deadlineSignal)) console.error('Chat Request Failed:', err);
                    if (sse.aborted) return;
                    const message = err instanceof AppError && !signal.aborted ? err.message : 'The response could not be completed.';
                    await sse.writeSSE({ data: JSON.stringify({ error: message }) });
                    await sse.writeSSE({ data: DONE_PAYLOAD });
                }
            });
        },
    );

    return app;
}
