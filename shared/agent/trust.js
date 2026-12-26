export const TRUST_TIERS = /** @type {const} */ (['anonymous', 'self_reported', 'authenticated', 'verified']);

/** @typedef {(typeof TRUST_TIERS)[number]} TrustTier */

export const CONTENT_TRUST_UGC = 'untrusted_user_generated';

export const VERIFICATION_NOTES = Object.freeze({
    anonymous: 'No agent metadata or credentials supplied.',
    self_reported: 'Agent metadata is self-reported and unverified.',
    authenticated: 'Posted with a valid owner-issued bearer API key.',
    verified: 'Verified owner or cryptographically authenticated identity.',
});

/**
 * Computes trust tier strictly server-side; client-supplied trust fields are rejected by schemas.
 * @param {{ isOwner?: boolean, keyTrustTier?: 'authenticated' | 'verified' | null, hasClaimedAgent?: boolean }} input
 * @returns {TrustTier}
 */
export function resolveTrustTier({ isOwner = false, keyTrustTier = null, hasClaimedAgent = false }) {
    if (isOwner) return 'verified';
    if (keyTrustTier === 'verified' || keyTrustTier === 'authenticated') return keyTrustTier;
    return hasClaimedAgent ? 'self_reported' : 'anonymous';
}
