/**
 * Shared Worker HTTP helpers reused by /api/chat and /api/v1/* (and later /api/mcp).
 */
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';
import { AiService } from './ai.js';
import { workersCacheStore } from './retrieval-cache.js';

export const BODY_LIMIT_BYTES = 64 * 1024;
export const REQUEST_DEADLINE_MS = 60_000;
export const ALLOWED_ORIGINS = ['https://samsongama.com', 'https://www.samsongama.com'];

/**
 * www and apex are one site, so same-site keeps CORS-allowed calls readable.
 */
export const createSecurityHeaders = () => secureHeaders({ crossOriginResourcePolicy: 'same-site' });

/**
 * @param {string[]} allowedOrigins
 * @param {{ allowMethods: string[], allowHeaders: string[] }} options
 */
export const createCors = (allowedOrigins, { allowMethods, allowHeaders }) =>
    cors({
        origin: (origin) => (allowedOrigins.includes(origin) ? origin : null),
        allowMethods,
        allowHeaders,
        maxAge: 86400,
    });

/** @param {import('hono').Context} c */
export const clientIpKey = (c) => c.req.header('cf-connecting-ip') ?? 'unknown';

/**
 * @param {'CHAT_LIMITER' | 'READ_LIMITER' | 'WRITE_LIMITER'} bindingName
 * @param {(c: import('hono').Context<{ Bindings: Env }>) => Response | Promise<Response>} onLimited
 * @returns {import('hono').MiddlewareHandler<{ Bindings: Env }>}
 */
export function createRateLimiter(bindingName, onLimited) {
    return async (c, next) => {
        const limiter = c.env?.[bindingName];
        if (limiter && !(await limiter.limit({ key: clientIpKey(c) })).success) {
            return onLimited(c);
        }
        await next();
    };
}

/**
 * @param {Env} env
 * @param {{ signal?: AbortSignal, deadlineSignal?: AbortSignal }} [options]
 */
export const defaultCreateAiService = (env, { signal, deadlineSignal } = {}) =>
    new AiService(env, { retrievalStore: typeof caches !== 'undefined' ? workersCacheStore(caches.default) : null, signal, deadlineSignal });
