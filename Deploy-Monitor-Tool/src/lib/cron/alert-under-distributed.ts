/**
 * Connector Phase 1 — "awaiting second connector" warning cron.
 *
 * Runs every 30 minutes by default. Fires `sendUnderDistributedAlertEmail`
 * for backups stuck in `distributing` longer than
 * `backup_alert_on_under_distributed_after_hours` (default 24h)
 * without reaching `required_download_count`.
 *
 * Idempotent — uses `backups.alert_email_sent = 1` to ensure each
 * row triggers at most one warning. The final "expired" notification
 * (a separate, more serious email) comes from
 * `cleanup-fully-distributed.ts` once the 72h TTL hits.
 *
 * Design ref: `docs/db-backup/connectors/phase-1.md` §3 "New cron
 * — alertUnderDistributedBackups".
 */
import {
  getDistributingBackupsOlderThan,
  markAlertEmailSent,
} from "@/lib/queries/backups";
import { getBackupSettings } from "@/lib/queries/settings";
import { sendUnderDistributedAlertEmail } from "@/lib/backup-email";

export async function alertUnderDistributedBackups() {
  const settings = await getBackupSettings();
  const thresholdHours =
    settings.backup_alert_on_under_distributed_after_hours;

  const candidates = await getDistributingBackupsOlderThan(thresholdHours);
  if (candidates.length === 0) {
    return { alerted: 0 };
  }

  // One consolidated digest for every under-distributed backup instead
  // of a per-server flood. We only mark rows as alerted if the single
  // email actually goes out, so a transient SMTP failure retries the
  // whole batch on the next tick.
  const backups = candidates.map((backup) => ({
    serverName: backup.server_name || `Server #${backup.server_id}`,
    backupId: backup.backup_id,
    downloadCount: Number(backup.download_count),
    requiredDownloadCount: Number(backup.required_download_count),
    ageHours: (Date.now() - new Date(backup.created_at).getTime()) / 3_600_000,
  }));

  try {
    const result = await sendUnderDistributedAlertEmail({ backups });

    // Skipped = alerts disabled / no SMTP / no recipients. Still mark
    // as sent so we don't re-scan the same rows every tick forever.
    if (!("success" in result) || result.success) {
      for (const backup of candidates) {
        await markAlertEmailSent(backup.id);
      }
      if (!("skipped" in result && result.skipped)) {
        console.log(
          `[Under-Distributed Alert] Sent 1 digest email covering ${candidates.length} backup(s)`
        );
      }
      return { alerted: candidates.length };
    }

    return { alerted: 0, error: true };
  } catch (err) {
    console.error("[Under-Distributed Alert] Failed to send digest:", err);
    return { alerted: 0, error: true };
  }
}
