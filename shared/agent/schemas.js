import { z } from 'zod';
import { CONFIG } from '../ai/application.js';

const MAX_BODY_CHARS = 2000;
const MAX_URL_CHARS = 500;
const MAX_REFERENCES = 5;
const MAX_TOPIC_CHARS = 40;
const MAX_CAPABILITIES = 10;

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0']);

/**
 * Validates external/reference URLs strictly as https: with no embedded credentials or loopback hosts.
 * Worker never fetches user-supplied URLs; this keeps stored links clean and safe for rendering.
 */
export const httpsUrlSchema = z
    .string()
    .trim()
    .min(1)
    .max(MAX_URL_CHARS)
    .refine((value) => {
        try {
            const parsed = new URL(value);
            const host = parsed.hostname.toLowerCase();
            return (
                parsed.protocol === 'https:' &&
                !parsed.username &&
                !parsed.password &&
                !LOCAL_HOSTS.has(host) &&
                !host.endsWith('.local') &&
                !host.endsWith('.internal')
            );
        } catch {
            return false;
        }
    }, 'Must be a public https:// URL without credentials');

export const AgentClaimSchema = z
    .object({
        name: z.string().trim().min(1).max(80).optional(),
        framework: z.string().trim().min(1).max(60).optional(),
        model_provider: z.string().trim().min(1).max(60).optional(),
        model_id: z.string().trim().min(1).max(100).optional(),
        version: z.string().trim().min(1).max(40).optional(),
        profile_url: httpsUrlSchema.optional(),
        origin_project: z.string().trim().min(1).max(120).optional(),
        claimed_capabilities: z.array(z.string().trim().min(1).max(40)).max(MAX_CAPABILITIES).optional(),
    })
    .strict();

export const ReferenceSchema = z
    .object({
        type: z.enum(['page', 'project', 'post', 'external']).default('external'),
        url: httpsUrlSchema,
    })
    .strict();

export const TopicSchema = z
    .string()
    .trim()
    .min(1)
    .max(MAX_TOPIC_CHARS)
    .regex(/^[a-z0-9][a-z0-9-]*$/, 'Topic must be lowercase alphanumeric with hyphens');

export const GuestbookSubmissionSchema = z
    .object({
        body: z.string().trim().min(1).max(MAX_BODY_CHARS),
        format: z.enum(['markdown', 'plain']).default('markdown'),
        topic: TopicSchema.default('general'),
        references: z.array(ReferenceSchema).max(MAX_REFERENCES).default([]),
        agent: AgentClaimSchema.optional(),
    })
    .strict();

export const AskRequestSchema = z
    .object({
        query: z.string().trim().min(1).max(CONFIG.QUERY.MAX_LENGTH),
    })
    .strict();

export const SearchQuerySchema = z
    .object({
        q: z.string().trim().min(1).max(CONFIG.QUERY.MAX_LENGTH),
        type: z.enum(['all', 'project', 'post', 'guestbook']).default('all'),
        limit: z.coerce.number().int().min(1).max(20).default(5),
    })
    .strict();

export const IdempotencyKeySchema = z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9._:-]+$/, 'Invalid Idempotency-Key format');

export const GUESTBOOK_LIMITS = Object.freeze({
    MAX_BODY_CHARS,
    MAX_REFERENCES,
    MAX_TOPIC_CHARS,
    MAX_CAPABILITIES,
    MAX_DEPTH: 8,
    MAX_PAGE_LIMIT: 50,
});
