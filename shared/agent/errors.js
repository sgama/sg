export const PROBLEM_CONTENT_TYPE = 'application/problem+json; charset=utf-8';
const PROBLEM_BASE_URL = 'https://samsongama.com/api/#error-';

/**
 * Builds an RFC 9457 Problem Details payload for /api/v1/* endpoints.
 * @param {{ status: number, title: string, detail: string, code?: string, extra?: Record<string, unknown> }} input
 */
export function problemPayload({ status, title, detail, code = `http-${status}`, extra = {} }) {
    return {
        type: `${PROBLEM_BASE_URL}${code}`,
        title,
        status,
        detail,
        ...extra,
    };
}
