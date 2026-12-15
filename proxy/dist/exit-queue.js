// Shared exitSessionQueue release, used by both the 1.x proxy path
// (src/proxy.ts) and the 2.x in-process plugin (src/plugin-v2/fetch.ts).
//
// The upstream keeps a queue slot leased per (Session-Id, Chat-Id, task)
// turn; POSTing exitSessionQueue frees it for the next turn. Callers await
// this before handing their concurrency-gate slot back: waiting is the point
// (the next turn must not start against a slot that is still leased
// upstream), but a wedged release call must not stall the queue either, so
// the wait is capped by EXIT_QUEUE_GRACE_MS and the retry chain finishes in
// the background. Never rejects: this runs on the slot-release path, where a
// throw would leak the slot.
import { DEVECO_EXIT_QUEUE_URL, EXIT_QUEUE_GRACE_MS, log, } from "./config.js";
import { envFetch } from "./env-fetch.js";
/** Release the upstream queue slot this turn held. Resolves once DevEco
 * confirms the release, or after `EXIT_QUEUE_GRACE_MS` when the call wedges
 * (the retry chain then finishes in the background). */
export function exitSessionQueue(params) {
    const { key, chatId, model, token, taskId } = params;
    // `encodeURIComponent` throws on a lone surrogate, and the model name is
    // client-supplied: an exit we cannot address must not blow up the release.
    let url = DEVECO_EXIT_QUEUE_URL;
    try {
        url = `${DEVECO_EXIT_QUEUE_URL}?modelId=${encodeURIComponent(model)}`;
    }
    catch {
        log.warn("exitSessionQueue: unencodable model name, releasing without modelId");
    }
    const attempt = async (retriesLeft) => {
        try {
            const r = await envFetch(url, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "Session-Id": key,
                    "Chat-Id": chatId,
                    "x-deveco-session": key,
                    "x-deveco-task": taskId,
                    Authorization: `Bearer ${token}`,
                },
                signal: AbortSignal.timeout(5_000),
            });
            if (r.ok) {
                // Silent when it works; a slot we failed to release is worth seeing,
                // since the symptom (errors after many turns) is otherwise baffling.
                log.debug(`exitSessionQueue -> ${r.status}`);
                return;
            }
            if (retriesLeft <= 0) {
                log.warn(`exitSessionQueue -> HTTP ${r.status}`);
                return;
            }
            log.warn(`exitSessionQueue -> HTTP ${r.status}, retrying`);
        }
        catch (err) {
            if (retriesLeft <= 0) {
                log.warn("exitSessionQueue failed", { error: String(err) });
                return;
            }
            log.warn("exitSessionQueue failed, retrying", { error: String(err) });
        }
        await new Promise((r) => setTimeout(r, 500));
        return attempt(retriesLeft - 1);
    };
    return new Promise((resolve) => {
        const finish = () => {
            clearTimeout(grace);
            resolve();
        };
        const grace = setTimeout(() => {
            log.warn(`exitSessionQueue unresolved after ${EXIT_QUEUE_GRACE_MS}ms; letting the next turn through`);
            resolve();
        }, EXIT_QUEUE_GRACE_MS);
        void attempt(1).then(finish, finish); // one initial attempt + one retry
    });
}
