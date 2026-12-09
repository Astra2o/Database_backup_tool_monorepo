/**
 * In-process pub/sub for backup-job state changes.
 *
 * Drives the admin live-event SSE feed (`/api/admin/job-events`).
 * Mutation paths call `publishJobUpdate(jobId)` whenever they touch a
 * job row; SSE connections subscribe to a fixed set of IDs and get a
 * fresh DB snapshot pushed only when something actually changes — so
 * an idle dashboard makes zero polling queries instead of the
 * previous 6 per minute.
 *
 * The one exception is `status='uploading'` — the SSE route keeps a
 * 10 s timer for that case because chunk progress is updated via
 * `backup_uploads` (no per-chunk publish, that would be a flood) and
 * the operator still wants a moving progress bar.
 *
 * Limitations:
 *
 *  - In-process only. If Monitool is ever scaled horizontally
 *    (multiple Node.js instances behind a load balancer), this bus
 *    will need to be replaced with Redis pub/sub or similar — a
 *    publish from instance A wouldn't reach a subscriber on instance
 *    B. Monitool runs single-instance today; revisit if that changes.
 *  - Fire-and-forget. We don't await listener execution, don't
 *    buffer, and don't replay missed events on reconnect. SSE
 *    consumers always pull a fresh snapshot when they receive an
 *    event, so a momentarily-missed publish is self-healing on the
 *    next mutation.
 */
import { EventEmitter } from "events";

const EVENT_NAME = "job-update";

// Module-level singleton — survives across requests within the same
// Node.js process. We set max-listeners to 0 because every SSE
// connection adds a listener and we don't want spurious "possible
// memory leak" warnings on a busy dashboard.
const bus = new EventEmitter();
bus.setMaxListeners(0);

/**
 * Notify subscribers that a backup-job row has changed. Safe to call
 * from anywhere — synchronously fires listeners, then returns. Never
 * throws to the caller (listener errors are logged and swallowed).
 */
export function publishJobUpdate(jobId: number): void {
  if (!Number.isInteger(jobId) || jobId <= 0) return;
  try {
    bus.emit(EVENT_NAME, jobId);
  } catch (err) {
    console.error("[job-event-bus] publish failed:", err);
  }
}

/**
 * Subscribe to job-update events that match the supplied watch set.
 * Returns an `unsubscribe` function the caller MUST invoke on cleanup
 * (e.g. when the SSE connection closes) to avoid leaking listeners.
 *
 * The watch set is captured by reference — callers can mutate it
 * after subscribing if the live set of watched jobs changes (e.g. a
 * job transitions to a terminal state and the route stops caring
 * about it). The handler will simply stop receiving events for IDs
 * removed from the set.
 */
export function subscribeJobUpdates(
  watch: Set<number>,
  handler: (jobId: number) => void
): () => void {
  const listener = (jobId: number) => {
    if (!watch.has(jobId)) return;
    try {
      handler(jobId);
    } catch (err) {
      console.error("[job-event-bus] listener threw:", err);
    }
  };
  bus.on(EVENT_NAME, listener);
  return () => {
    bus.off(EVENT_NAME, listener);
  };
}
