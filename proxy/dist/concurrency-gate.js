// FIFO concurrency gate shared by the 1.x proxy path (src/proxy.ts) and the
// 2.x in-process plugin (src/plugin-v2/fetch.ts), so the queueing semantics
// (bounded queue, admission cooldown, abort handling) cannot drift between
// the two request paths. The 1.x buildAuthedFetch (src/plugin.ts) stays
// fire-and-forget and un-gated; it is the forward-compat path only.
import { log } from "./config.js";
/**
 * FIFO semaphore capping how many upstream requests run at once. DevEco
 * throttles bursts per account, so a burst degrades into a queue instead of a
 * failure; waiters are admitted in arrival order. The width comes from
 * `DEVECO_MAX_CONCURRENCY` (1 = strictly one at a time).
 *
 * `cooldownMs` (from `DEVECO_QUEUE_COOLDOWN_SEC`) pauses before a waiter is let
 * through, so consecutive turns don't hammer the backend back-to-back. Only
 * requests that actually had to queue pay it — one that finds a free slot
 * starts immediately.
 *
 * The queue itself is bounded by `maxQueue` (from `DEVECO_MAX_QUEUE`): a
 * request arriving at a full queue is refused (`queue-full`) rather than
 * stacked, so the backlog can't grow without limit behind a long turn.
 */
export class ConcurrencyGate {
    limit;
    cooldownMs;
    maxQueue;
    active = 0;
    waiters = [];
    constructor(limit, cooldownMs = 0, maxQueue = Number.POSITIVE_INFINITY) {
        this.limit = Math.max(1, Math.floor(limit));
        this.cooldownMs = Math.max(0, cooldownMs);
        this.maxQueue = Math.max(0, Math.floor(maxQueue));
    }
    /**
     * Take a slot, or wait for one. `admitted` means the caller owes exactly one
     * `release()`; `abandoned` means `signal` aborted while queued, in which case
     * no slot was taken and nothing is owed. Without the signal an abandoned
     * waiter was still admitted later, just to notice its client was gone, and
     * that hand-over cost the queue another cooldown. `queue-full` means the
     * queue already held `maxQueue` waiters: the request was not accepted, so a
     * burst is answered with 429s instead of unbounded waiting.
     */
    async acquire(label, signal) {
        if (signal?.aborted)
            return "abandoned";
        if (this.active < this.limit) {
            this.active++;
            return "admitted";
        }
        if (this.waiters.length >= this.maxQueue) {
            log.warn(`proxy: queue full (${this.waiters.length} waiting), refusing ${label}`);
            return "queue-full";
        }
        log.debug(`proxy: queued ${label} (all ${this.limit} upstream slot(s) busy, ${this.waiters.length} ahead)`);
        return new Promise((resolve) => {
            const waiter = {
                label,
                resolve,
                enqueuedAt: Date.now(),
                granted: false,
                timer: null,
                detach: () => { },
            };
            if (signal) {
                const onAbort = () => this.cancel(waiter);
                signal.addEventListener("abort", onAbort, { once: true });
                waiter.detach = () => signal.removeEventListener("abort", onAbort);
            }
            this.waiters.push(waiter);
        });
    }
    release() {
        const next = this.waiters.shift();
        if (!next) {
            this.active--;
            return;
        }
        // The freed slot moves straight to the next waiter — still counted as
        // active, so a request arriving during the cooldown queues behind it
        // instead of stealing the slot that was already promised.
        next.granted = true;
        const admit = () => {
            next.timer = null;
            next.detach();
            log.debug(`proxy: admitted ${next.label} after ${Date.now() - next.enqueuedAt}ms ` +
                `(${this.waiters.length} still queued)`);
            next.resolve("admitted");
        };
        if (this.cooldownMs > 0) {
            log.debug(`proxy: cooling down ${this.cooldownMs}ms before admitting the next queued request`);
            next.timer = setTimeout(admit, this.cooldownMs);
        }
        else {
            admit();
        }
    }
    /**
     * Drop a waiter whose caller gave up. Still queued: take it out of the queue,
     * the slot count is untouched (a queued waiter was never counted). Already
     * granted and merely cooling down: the slot is HIS, so it is passed on
     * exactly as a release() would — never dropped on the floor.
     */
    cancel(waiter) {
        if (waiter.granted) {
            if (waiter.timer)
                clearTimeout(waiter.timer);
            waiter.timer = null;
            log.debug(`proxy: ${waiter.label} left during the cooldown, passing its slot on`);
            waiter.resolve("abandoned");
            this.release();
            return;
        }
        const idx = this.waiters.indexOf(waiter);
        if (idx >= 0)
            this.waiters.splice(idx, 1);
        waiter.detach();
        log.debug(`proxy: dropped queued ${waiter.label} (caller gone)`);
        waiter.resolve("abandoned");
    }
}
