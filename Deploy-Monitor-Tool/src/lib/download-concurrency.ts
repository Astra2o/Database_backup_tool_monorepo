/**
 * Backup-download concurrency cap — defense-in-depth alongside the
 * per-stream backpressure in `src/app/api/backups/download/[id]/route.ts`.
 *
 * Why both? Backpressure already bounds RAM per active stream to
 * ~256 KB (4 × 64 KB chunks), so 10 parallel downloads should
 * consume <3 MB of queue. This semaphore exists as a hard ceiling
 * so that:
 *
 *   - A regression in the backpressure wiring can't blow up RAM
 *     unnoticed.
 *   - The temp file cache + open file descriptors stay predictable
 *     when an operator sets `BACKUP_DOWNLOAD_MAX_CONCURRENT` low to
 *     match a tiny instance.
 *
 * Default cap = 12: comfortably covers the documented worst case
 * (5 connectors × 2 parallel downloads = 10) with two slots of
 * headroom. Override via `BACKUP_DOWNLOAD_MAX_CONCURRENT` env.
 *
 * Single-instance only. If Monitool is ever deployed behind a load
 * balancer with N replicas, the effective cap multiplies — replace
 * this with a DB-backed semaphore (see `backup_connector_downloads`
 * counts) before that happens. Single-instance is confirmed for the
 * current deployment.
 */

const MAX_CONCURRENT_DOWNLOADS = (() => {
  const raw = process.env.BACKUP_DOWNLOAD_MAX_CONCURRENT;
  const parsed = raw ? parseInt(raw, 10) : NaN;
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  return 12;
})();

let active = 0;
const waiters: Array<() => void> = [];

/**
 * Acquire a download slot. Resolves immediately when the active count
 * is under the cap, or queues FIFO behind in-flight downloads when
 * the cap is hit.
 *
 * Returns an idempotent release function — call it exactly once when
 * the download completes, errors, or the client disconnects. Calling
 * release twice is a no-op (guarded internally) so it's safe to wire
 * into both a stream's `end`/`error` handlers and a cleanup() that
 * may also fire on abort.
 */
export async function acquireDownloadSlot(): Promise<() => void> {
  if (active >= MAX_CONCURRENT_DOWNLOADS) {
    await new Promise<void>((resolve) => waiters.push(resolve));
  }
  active++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    active--;
    const next = waiters.shift();
    if (next) next();
  };
}

/** Diagnostic helper — current count of in-flight downloads. */
export function getActiveDownloadCount(): number {
  return active;
}

/** Diagnostic helper — number of requests parked waiting for a slot. */
export function getWaitingDownloadCount(): number {
  return waiters.length;
}

/** Diagnostic helper — effective cap (after env override). */
export function getDownloadConcurrencyLimit(): number {
  return MAX_CONCURRENT_DOWNLOADS;
}
