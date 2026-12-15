// Real-name gate, ported from deveco-code
// packages/opencode/src/plugin/deveco/access.ts (the service-agreement half of
// that file is CLI-only and has no equivalent here).
//
// A signed-in account that has not completed HUAWEI real-name verification
// cannot use the built-in models, and the upstream failure is opaque. Checking
// here turns it into a readable instruction.
//
// Only consulted when the cached account status says "not verified": a verified
// account never pays for the extra round-trip. Verdicts are cached per
// (userId, accessToken) for 30s and concurrent turns share one in-flight
// check, so a burst of queued turns cannot fan out into a burst of auth
// requests.
export const REAL_NAME_REQUIRED_MESSAGE = "Complete HUAWEI real-name authentication and retry in 30 seconds.";
export const REAL_NAME_UNVERIFIED_MESSAGE = "Unable to verify HUAWEI real-name status. Check your network and retry in 30 seconds.";
const RECHECK_INTERVAL_MS = 30_000;
// One verdict per identity: a token rotation must not evict (nor be evicted
// by) another identity's cached verdict or in-flight check.
const cache = new Map();
/** Reset for tests. */
export function resetRealNameCache() {
    cache.clear();
}
/**
 * Returns null when access may proceed, otherwise the message to refuse with.
 * `verify` is expected to hit the auth server and resolve to true (verified),
 * false (not verified) or null (could not tell).
 */
export async function checkRealNameGate(input) {
    const key = JSON.stringify([input.userId, input.accessToken]);
    const now = Date.now();
    const recent = cache.get(key);
    if (recent && recent.expires <= now)
        cache.delete(key);
    const fresh = recent && recent.expires > now ? recent : undefined;
    // A verdict already reached for this identity: reuse it until it expires.
    if (fresh && !fresh.pending)
        return fresh.message;
    const pending = fresh?.pending ?? input.verify();
    const entry = fresh ?? { expires: now + RECHECK_INTERVAL_MS, message: REAL_NAME_UNVERIFIED_MESSAGE, pending };
    cache.set(key, entry);
    const verified = await pending;
    // Only mutate the entry while it is still this key's cache entry.
    if (cache.get(key) === entry)
        entry.pending = undefined;
    if (verified === true) {
        if (cache.get(key) === entry)
            cache.delete(key);
        return null;
    }
    entry.message = verified === false ? REAL_NAME_REQUIRED_MESSAGE : REAL_NAME_UNVERIFIED_MESSAGE;
    return entry.message;
}
