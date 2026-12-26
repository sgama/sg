import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { AiService } from '../../functions/_lib/ai.js';
import { createApiV1App } from '../../functions/_lib/api-v1-app.js';
import { PROBLEM_CONTENT_TYPE } from '../../shared/agent/errors.js';
import { createSseMessageStream } from '../../shared/ai/chat-stream.js';
import { AI_CONFIG } from '../../shared/ai/application.js';

const mockVector = Array.from({ length: AI_CONFIG.embedding.dimensions }, () => 0.1);

function makeEnv(overrides = {}) {
    return /** @type {any} */ ({
        AI: { run: async () => ({ data: [mockVector] }) },
        VECTORIZE_INDEX: { query: async () => ({ matches: [] }), getByIds: async () => [] },
        AI_CORPUS_NAMESPACE: 'corpus-test',
        GUESTBOOK_ENABLED: 'false',
        ...overrides,
    });
}

describe('AiService.search', () => {
    test('filters internal context, low scores and non-matching types without rewriting', async () => {
        let aiCalls = 0;
        const env = makeEnv({
            AI: {
                run: async () => {
                    aiCalls += 1;
                    return { data: [mockVector] };
                },
            },
            VECTORIZE_INDEX: {
                query: async () => ({
                    matches: [
                        { id: '1', score: 0.9, metadata: { title: 'Internal', url: '/_context/career/', text: 'secret internal label' } },
                        { id: '2', score: 0.2, metadata: { title: 'Low', url: '/posts/low/', text: 'below min score' } },
                        { id: '3', score: 0.85, metadata: { title: 'Post', url: '/posts/rag/', text: 'RAG engineering post' } },
                        { id: '4', score: 0.8, metadata: { title: 'Project', url: '/portfolio/bitcomplete/', text: 'GitOps across 20 clusters' } },
                    ],
                }),
                getByIds: async () => [],
            },
        });

        const service = new AiService(env);
        const allHits = await service.search('kubernetes', { limit: 5, type: 'all' });
        assert.equal(aiCalls, 1);
        assert.deepEqual(
            allHits.map((hit) => hit.url),
            ['/posts/rag/', '/portfolio/bitcomplete/'],
        );

        const projectHits = await service.search('kubernetes', { limit: 5, type: 'project' });
        assert.deepEqual(
            projectHits.map((hit) => hit.url),
            ['/portfolio/bitcomplete/'],
        );
    });
});

describe('api-v1-app', () => {
    test('GET /meta reports guestbook state honestly without querying D1', async () => {
        const app = createApiV1App();

        const disabledRes = await app.request('/meta', {}, makeEnv({ GUESTBOOK_ENABLED: 'false' }));
        assert.equal(disabledRes.status, 200);
        assert.equal(disabledRes.headers.get('X-Content-Type-Options'), 'nosniff');
        const disabled = await disabledRes.json();
        assert.equal(disabled.capabilities.guestbook, 'disabled');

        const missingDbRes = await app.request('/meta', {}, makeEnv({ GUESTBOOK_ENABLED: 'true', DB: undefined }));
        const missingDb = await missingDbRes.json();
        assert.equal(missingDb.capabilities.guestbook, 'unavailable');

        const enabledRes = await app.request('/meta', {}, makeEnv({ GUESTBOOK_ENABLED: 'true', DB: {} }));
        const enabled = await enabledRes.json();
        assert.equal(enabled.capabilities.guestbook, 'enabled');
    });

    test('GET /search returns partial success when guestbook fails or is disabled', async (t) => {
        t.mock.method(console, 'error', () => {});
        const app = createApiV1App({
            createAiService: () =>
                /** @type {any} */ ({
                    search: async () => [
                        { title: 'Bitcomplete', url: '/portfolio/bitcomplete/', excerpt: 'GitOps', score: 0.9, source_type: 'project' },
                    ],
                }),
            searchGuestbook: async () => {
                throw new Error('D1 unavailable');
            },
        });

        const disabledRes = await app.request('/search?q=gitops&type=all', {}, makeEnv({ GUESTBOOK_ENABLED: 'false' }));
        assert.equal(disabledRes.status, 200);
        const disabled = await disabledRes.json();
        assert.equal(disabled.portfolio_status, 'ok');
        assert.equal(disabled.portfolio_hits.length, 1);
        assert.equal(disabled.guestbook_status, 'disabled');

        const failedRes = await app.request('/search?q=gitops&type=all', {}, makeEnv({ GUESTBOOK_ENABLED: 'true', DB: {} }));
        assert.equal(failedRes.status, 200);
        const failed = await failedRes.json();
        assert.equal(failed.portfolio_status, 'ok');
        assert.equal(failed.guestbook_status, 'unavailable');
        assert.deepEqual(failed.guestbook_hits, []);
    });

    test('GET /search enforces READ_LIMITER and returns RFC 9457 429', async () => {
        const app = createApiV1App();
        const res = await app.request('/search?q=go', {}, makeEnv({ READ_LIMITER: { limit: async () => ({ success: false }) } }));
        assert.equal(res.status, 429);
        assert.equal(res.headers.get('Content-Type'), PROBLEM_CONTENT_TYPE);
        assert.equal(res.headers.get('Retry-After'), '60');
        const body = await res.json();
        assert.equal(body.status, 429);
    });

    test('GET /search validates query and returns 503 when strict portfolio search lacks bindings', async () => {
        const app = createApiV1App();
        const badRes = await app.request('/search?q=', {}, makeEnv());
        assert.equal(badRes.status, 400);
        assert.equal(badRes.headers.get('Content-Type'), PROBLEM_CONTENT_TYPE);

        const missingRes = await app.request('/search?q=go&type=project', {}, makeEnv({ AI: undefined }));
        assert.equal(missingRes.status, 503);
        assert.equal(missingRes.headers.get('Content-Type'), PROBLEM_CONTENT_TYPE);
    });

    test('POST /ask abstains cleanly and rejects extra fields', async () => {
        const app = createApiV1App({
            createAiService: () =>
                /** @type {any} */ ({
                    retrieve: async () => ({ contextText: '', evidence: [] }),
                    responseMetrics: (opts) => ({ abstained: Boolean(opts?.abstained) }),
                }),
        });

        const invalidRes = await app.request(
            '/ask',
            { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: 'hi', extra: true }) },
            makeEnv(),
        );
        assert.equal(invalidRes.status, 400);
        assert.equal(invalidRes.headers.get('Content-Type'), PROBLEM_CONTENT_TYPE);

        const abstainRes = await app.request(
            '/ask',
            { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: 'What is salary?' }) },
            makeEnv(),
        );
        assert.equal(abstainRes.status, 200);
        const body = await abstainRes.json();
        assert.equal(body.abstained, true);
        assert.deepEqual(body.sources, []);
    });

    test('POST /ask drains normalized SSE stream into JSON response', async () => {
        const app = createApiV1App({
            createAiService: () =>
                /** @type {any} */ ({
                    retrieve: async () => ({
                        contextText: 'Samson built a distributed Go load tester at Demonware sustaining 10M req/min.',
                        evidence: [{ title: 'Resume', url: '/resume/', text: '10M req/min' }],
                    }),
                    generateStream: async () => createSseMessageStream('He built a Go load tester.', { totalMs: 12 }),
                    responseMetrics: () => ({ totalMs: 12 }),
                }),
        });

        const res = await app.request(
            '/ask',
            { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: 'What did Samson build in Go?' }) },
            makeEnv(),
        );
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.abstained, false);
        assert.equal(body.answer, 'He built a Go load tester.');
        assert.equal(body.sources.length, 1);
        assert.deepEqual(body.metrics, { totalMs: 12 });
    });

    test('POST /ask enforces CHAT_LIMITER and returns 503 when AI binding is missing', async () => {
        const app = createApiV1App();

        const limitedRes = await app.request(
            '/ask',
            { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: 'hi' }) },
            makeEnv({ CHAT_LIMITER: { limit: async () => ({ success: false }) } }),
        );
        assert.equal(limitedRes.status, 429);
        assert.equal(limitedRes.headers.get('Content-Type'), PROBLEM_CONTENT_TYPE);

        const missingRes = await app.request(
            '/ask',
            { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: 'hi' }) },
            makeEnv({ AI: undefined }),
        );
        assert.equal(missingRes.status, 503);
        assert.equal(missingRes.headers.get('Content-Type'), PROBLEM_CONTENT_TYPE);
    });
});
