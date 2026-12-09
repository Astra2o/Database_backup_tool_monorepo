/**
 * Connector Phase 1 dispatcher.
 *
 * **What this does each tick** (every 30 s by default):
 *
 *  1. Pick every backup still owed to anyone — `status IN
 *     ('available','distributing')` AND
 *     `download_count < required_download_count` AND not past TTL.
 *  2. Find online connectors — `is_active=1` AND `last_heartbeat_at`
 *     within `backup_collector_offline_threshold_seconds`.
 *  3. For each backup × each online connector that hasn't already
 *     confirmed:
 *     - UPSERT a `notified` ledger row (idempotent),
 *     - emit SSE `BACKUP_READY` if the connector has an open stream.
 *  4. Reset stale `downloading` ledger rows back to `notified` so a
 *     connector that crashed mid-download gets re-offered.
 *  5. Flip backups already past their `required_download_count` to
 *     `fully_distributed` (defensive — should normally happen inside
 *     `/confirm`, but a multi-replica race could miss it).
 *
 * **What changed vs the pre-Phase-1 dispatcher**:
 *
 *  - No more single-collector failover with a 6-attempt cap. Every
 *    online connector is notified in parallel; the ≥N-of-M
 *    `download_count` rule handles success/failure naturally.
 *  - No more `backup_delivery_attempts` writes from here — that
 *    table is preserved for backwards-compat with old admin views
 *    but the canonical ledger is `backup_connector_downloads`.
 *  - "All collectors exhausted → mark failed" was removed. A
 *    backup that nobody picks up sits in `available`/`distributing`
 *    until the cleanup cron times it out via `max_age_hours`.
 *
 * Design ref: `docs/db-backup/connectors/phase-1.md` §3.
 */
import {
  getDistributableBackups,
  refreshBackupDistributionStatus,
} from "@/lib/queries/backups";
import { getOnlineCollectorsOrdered } from "@/lib/queries/collectors";
import {
  upsertNotified,
  getCollectorIdsAlreadyDownloaded,
  resetStaleDownloadingRows,
  resetDownloadingForOfflineCollectors,
} from "@/lib/queries/backup-connector-downloads";
import { getBackupSettings } from "@/lib/queries/settings";
import { sendToCollector } from "@/lib/sse";

/**
 * Backstop for `downloading` ledger rows whose collector is still
 * heartbeating but whose actual transfer has stalled (slow network,
 * paused TCP, etc.). Lowered from the original 30-minute window
 * because Phase 1's faster recovery layers (TCP-abort revert in the
 * download route + heartbeat-stale sweep below) now cover the common
 * failure modes; this is purely the "alive but stuck" backstop.
 *
 * Override via `BACKUP_STALE_DOWNLOADING_MINUTES` when load-testing
 * with intentionally slow networks.
 */
const STALE_DOWNLOADING_MINUTES = parseInt(
  process.env.BACKUP_STALE_DOWNLOADING_MINUTES || "5"
);

export async function dispatchBackups() {
  const settings = await getBackupSettings();
  const thresholdSeconds = settings.backup_collector_offline_threshold_seconds;
  const maxAgeHours = settings.backup_pending_backup_max_age_hours;

  // Step 4 — self-healing. Doing this first lets the same tick
  // re-fan-out anything that just got unblocked.
  //
  // Two passes, fastest-first:
  //   (a) offline-collector sweep — releases locks held by collectors
  //       whose heartbeat has gone stale (~heartbeat threshold), is
  //       deactivated, or soft-deleted. Catches the half-open socket
  //       case where the download route's TCP-abort handler never
  //       fired.
  //   (b) time-based stale sweep — the slow-but-alive backstop for
  //       collectors that are heartbeating but whose transfer has
  //       stalled longer than `STALE_DOWNLOADING_MINUTES`.
  const offlineReset = await resetDownloadingForOfflineCollectors(
    thresholdSeconds
  );
  if (offlineReset > 0) {
    console.log(
      `[Backup Dispatcher] Reset ${offlineReset} downloading rows held by offline collectors`
    );
  }

  const resetCount = await resetStaleDownloadingRows(STALE_DOWNLOADING_MINUTES);
  if (resetCount > 0) {
    console.log(
      `[Backup Dispatcher] Reset ${resetCount} stale downloading rows (>${STALE_DOWNLOADING_MINUTES} min)`
    );
  }

  const backups = await getDistributableBackups(maxAgeHours);
  if (backups.length === 0) {
    return { notified: 0, fullyDistributed: 0 };
  }

  const collectors = await getOnlineCollectorsOrdered(thresholdSeconds);
  // If nobody is online we still fall through the "already meets
  // threshold?" pass below — handy for catching `confirm` races
  // committed by another instance — but skip the fan-out work.
  let notified = 0;
  let fullyDistributed = 0;

  for (const backup of backups) {
    // Step 5 — defensive threshold check. If a concurrent confirm
    // already pushed us over the line, refresh the row instead of
    // re-notifying.
    if (backup.download_count >= backup.required_download_count) {
      const refreshed = await refreshBackupDistributionStatus(backup.id);
      if (refreshed.fullyDistributed) {
        fullyDistributed++;
        continue;
      }
    }

    if (collectors.length === 0) continue;

    // Skip connectors that have already confirmed this backup.
    const alreadyDownloaded = new Set(
      await getCollectorIdsAlreadyDownloaded(backup.id)
    );

    for (const collector of collectors) {
      if (alreadyDownloaded.has(collector.id)) continue;

      try {
        await upsertNotified(backup.id, collector.id);
      } catch (err) {
        console.error(
          `[Backup Dispatcher] upsertNotified failed (backup ${backup.id} → collector ${collector.id}):`,
          err
        );
        continue;
      }

      // Best-effort SSE push. If the socket is gone the connector
      // will pick this up via its next `/poll`.
      //
      // `createdAt` is forwarded as the same Date the row carries so
      // that `JSON.stringify` produces the identical ISO string that
      // `/api/collector/pending-backups` returns for the same row —
      // SSE and the authoritative pull stay byte-for-byte aligned.
      sendToCollector(collector.collector_id, "BACKUP_READY", {
        backupId: backup.backup_id,
        serverId: backup.server_id,
        serverName: backup.server_name,
        projectLabel: backup.project_label,
        fileName: backup.file_name,
        fileSize: Number(backup.file_size),
        sha256: backup.sha256,
        createdAt: backup.created_at,
        priority: "normal",
      });

      notified++;
    }
  }

  if (notified > 0 || fullyDistributed > 0) {
    console.log(
      `[Backup Dispatcher] Notified ${notified} connector-backup pairs; closed ${fullyDistributed} backups`
    );
  }

  return { notified, fullyDistributed };
}
