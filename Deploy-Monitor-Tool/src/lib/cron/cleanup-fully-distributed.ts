/**
 * Connector Phase 1 — cleanup cron.
 *
 * Runs every 5 minutes by default. Two passes per tick:
 *
 *  1. For each `fully_distributed` backup whose temp file is still on
 *     disk, delete the file and set `temp_deleted_at = NOW()`. This
 *     is the actual ≥N-of-M retention deletion — the `/confirm`
 *     endpoint only flips the status, the file delete happens
 *     out-of-band so the connector's HTTP call doesn't have to wait
 *     for the unlink.
 *
 *  2. For each backup older than `backup_pending_backup_max_age_hours`
 *     that never reached `required_download_count`, mark it
 *     `expired` (had ≥1 confirmed copy — at least one connector
 *     still has the data) or `failed` (zero confirms — total
 *     delivery failure). Send the matching email, delete the temp
 *     file, broadcast `BACKUP_REVOKED` to any connected connectors
 *     so they can drop the in-flight queue row.
 *
 * Idempotency: every database mutation here is guarded so a second
 * cron instance running in parallel never double-acts (status
 * filters, `temp_deleted_at IS NULL` checks, `alert_email_sent`
 * flags, etc.).
 *
 * Design ref: `docs/db-backup/connectors/phase-1.md` §3 "New cron".
 */
import {
  getFullyDistributedBackupsWithFile,
  getExpiredUndistributedBackups,
  markBackupExpiredOrFailed,
  markTempDeleted,
} from "@/lib/queries/backups";
import { deleteTempFile } from "@/lib/storage";
import { getBackupSettings } from "@/lib/queries/settings";
import {
  sendDeliveryFailureEmail,
  sendExpiredPartialDistributionEmail,
} from "@/lib/backup-email";
import { broadcastRevoked } from "@/lib/sse";

export async function cleanupFullyDistributedBackups() {
  const settings = await getBackupSettings();
  const maxAgeHours = settings.backup_pending_backup_max_age_hours;

  let deletedFiles = 0;
  let expired = 0;
  let failed = 0;

  // Pass 1 — actual ≥N-of-M temp file deletion.
  const fullyDistributed = await getFullyDistributedBackupsWithFile();
  for (const backup of fullyDistributed) {
    try {
      await deleteTempFile(backup.backup_id);
      await markTempDeleted(backup.id);
      deletedFiles++;
    } catch (err) {
      console.error(
        `[Cleanup] Failed to delete temp file for backup ${backup.backup_id}:`,
        err
      );
    }
  }

  // Pass 2 — TTL expiry. Anything stuck below the threshold past the
  // TTL gets dropped (with a matching email).
  const expiredBackups = await getExpiredUndistributedBackups(maxAgeHours);
  for (const backup of expiredBackups) {
    const hasPartial = Number(backup.download_count) > 0;
    const finalStatus: "expired" | "failed" = hasPartial ? "expired" : "failed";
    try {
      // Best-effort temp delete (the file may already be gone if
      // someone confirmed concurrently).
      await deleteTempFile(backup.backup_id);
      await markBackupExpiredOrFailed(backup.id, finalStatus);

      // Notify any connected connectors that this row is gone so
      // they drop the queue entry rather than keep retrying.
      broadcastRevoked(
        backup.backup_id,
        finalStatus === "expired" ? "expired" : "failed"
      );

      if (hasPartial) {
        await sendExpiredPartialDistributionEmail({
          serverName: backup.server_name || `Server #${backup.server_id}`,
          backupId: backup.backup_id,
          downloadCount: Number(backup.download_count),
          requiredDownloadCount: Number(backup.required_download_count),
        });
        expired++;
      } else {
        await sendDeliveryFailureEmail({
          serverName: backup.server_name || `Server #${backup.server_id}`,
          backupId: backup.backup_id,
        });
        failed++;
      }
    } catch (err) {
      console.error(
        `[Cleanup] Failed to expire backup ${backup.backup_id}:`,
        err
      );
    }
  }

  if (deletedFiles > 0 || expired > 0 || failed > 0) {
    console.log(
      `[Cleanup] Deleted ${deletedFiles} fully-distributed temp files; ${expired} expired (partial), ${failed} failed (no copies)`
    );
  }

  return { deletedFiles, expired, failed };
}
