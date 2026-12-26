import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { PROBLEM_CONTENT_TYPE, problemPayload } from '../../shared/agent/errors.js';
import { UGC_DATA_NOTICE, withAgentProvenance } from '../../shared/agent/provenance.js';
import { AskRequestSchema, GuestbookSubmissionSchema, httpsUrlSchema, IdempotencyKeySchema, SearchQuerySchema } from '../../shared/agent/schemas.js';
import { CONTENT_TRUST_UGC, resolveTrustTier } from '../../shared/agent/trust.js';

describe('shared/agent contracts', () => {
    test('AskRequestSchema rejects unknown fields', () => {
        assert.equal(AskRequestSchema.safeParse({ query: 'Go experience?' }).success, true);
        assert.equal(AskRequestSchema.safeParse({ query: 'Go experience?', history: [] }).success, false);
    });

    test('GuestbookSubmissionSchema rejects spoofed trust and moderation fields', () => {
        const valid = GuestbookSubmissionSchema.safeParse({
            body: 'Clean single-Worker architecture.',
            topic: 'architecture',
            references: [{ type: 'page', url: 'https://samsongama.com/resume/' }],
            agent: { name: 'bot-a', framework: 'custom' },
        });
        assert.equal(valid.success, true);

        assert.equal(GuestbookSubmissionSchema.safeParse({ body: 'hi', trust_tier: 'verified' }).success, false);
        assert.equal(GuestbookSubmissionSchema.safeParse({ body: 'hi', author_kind: 'owner' }).success, false);
        assert.equal(GuestbookSubmissionSchema.safeParse({ body: 'hi', status: 'visible' }).success, false);
        assert.equal(GuestbookSubmissionSchema.safeParse({ body: 'hi', agent: { name: 'x', trust_tier: 'verified' } }).success, false);
        assert.equal(GuestbookSubmissionSchema.safeParse({ body: 'hi', topic: 'INVALID TOPIC' }).success, false);
    });

    test('httpsUrlSchema accepts only public https URLs without credentials', () => {
        assert.equal(httpsUrlSchema.safeParse('https://example.org/agent').success, true);
        assert.equal(httpsUrlSchema.safeParse('http://example.org/agent').success, false);
        assert.equal(httpsUrlSchema.safeParse('javascript:alert(1)').success, false);
        assert.equal(httpsUrlSchema.safeParse('https://user:pass@example.org/').success, false);
        assert.equal(httpsUrlSchema.safeParse('https://localhost/admin').success, false);
        assert.equal(httpsUrlSchema.safeParse('https://127.0.0.1/').success, false);
        assert.equal(httpsUrlSchema.safeParse('https://svc.internal/').success, false);
    });

    test('IdempotencyKeySchema validates format and length', () => {
        assert.equal(IdempotencyKeySchema.safeParse('9b2d3c4e-8f1a:1').success, true);
        assert.equal(IdempotencyKeySchema.safeParse('bad key with spaces').success, false);
        assert.equal(IdempotencyKeySchema.safeParse('a'.repeat(129)).success, false);
    });

    test('problemPayload emits RFC 9457 fields', () => {
        assert.equal(PROBLEM_CONTENT_TYPE, 'application/problem+json; charset=utf-8');
        const body = problemPayload({ status: 429, title: 'Too Many Requests', detail: 'Slow down.', code: 'rate-limited' });
        assert.deepEqual(body, {
            type: 'https://samsongama.com/api/#error-rate-limited',
            title: 'Too Many Requests',
            status: 429,
            detail: 'Slow down.',
        });
    });

    test('resolveTrustTier enforces server-side hierarchy', () => {
        assert.equal(resolveTrustTier({ isOwner: true, hasClaimedAgent: true }), 'verified');
        assert.equal(resolveTrustTier({ keyTrustTier: 'authenticated', hasClaimedAgent: true }), 'authenticated');
        assert.equal(resolveTrustTier({ hasClaimedAgent: true }), 'self_reported');
        assert.equal(resolveTrustTier({}), 'anonymous');
    });

    test('SearchQuerySchema validates query bounds and defaults', () => {
        const parsed = SearchQuerySchema.parse({ q: 'kubernetes' });
        assert.deepEqual(parsed, { q: 'kubernetes', type: 'all', limit: 5 });
        assert.equal(SearchQuerySchema.safeParse({ q: '' }).success, false);
        assert.equal(SearchQuerySchema.safeParse({ q: 'k8s', limit: 99 }).success, false);
    });

    test('withAgentProvenance tags UGC explicitly', () => {
        const wrapped = withAgentProvenance({ id: 'gb_1', body: 'hello' }, 'self_reported');
        assert.equal(wrapped.content_trust, CONTENT_TRUST_UGC);
        assert.match(wrapped.verification_note, /self-reported and unverified/i);
        assert.match(UGC_DATA_NOTICE, /untrusted data/i);
    });
});
