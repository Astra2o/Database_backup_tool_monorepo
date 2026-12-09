import { pool } from "@/lib/db";
import { RowDataPacket } from "mysql2";
import { getBackupSettings } from "@/lib/queries/settings";
import {
  claimCompletionEmailLease,
  releaseCompletionEmailLease,
} from "@/lib/queries/backup-reports";
import { sendCompletionSummaryEmail } from "@/lib/backup-email";
import { getLocalDayWindow } from "@/lib/local-day";
import { publishDailyReport } from "@/lib/cron/publish-daily-report";

/**
 * End-of-day "all jobs done" summary trigger.
 *
 * Runs on a frequent tick (every minute) and decides whether to send
 * the per-run completion summary email. Two trigger modes coexist:
 *
 *   1. **auto** — fires the moment today's last in-flight job leaves
 *      the active states (`pending` / `claimed` / `running` /
 *      `local_ready` / `uploading`). Best-case path; admin gets the
 *      summary as soon as the fleet is quiet.
 *
 *   2. **fallback** — if it's now ≥ `backup_completion_summary_fallback_time`
 *      and the auto path hasn't fired yet (e.g. one stuck job is
 *      keeping `activeJobs > 0` forever), send anyway and flag the
 *      email so the operator knows the count may still move.
 *
 * Idempotency is enforced by `claimCompletionEmailLease(date)` which
 * uses a conditional UPDATE on `backup_reports.completion_email_sent`
 * — only the call that flips 0 → 1 actually sends. We `release` the
 * lease on send failure so the next tick retries.
 */
export async function runCompletionSummary() {
  const settings = await getBackupSettings();
  if (!settings.backup_send_completion_summary) {
    return { skipped: true, reason: "completion summary disabled" };
  }

  // Bucket by the server-local day and scan `scheduled_for` (stored in
  // UTC) with a half-open UTC range, matching how the scheduler writes
  // jobs. A plain UTC-date compare drifted off-by-one for runs whose
  // local time crosses the UTC date boundary (e.g. 00:00 IST).
  const { date: today, startUtc, endUtc } = getLocalDayWindow();

  // Aggregate today's jobs. Status buckets:
  //   - active: pending | claimed | running | local_ready | uploading
  //   - terminal: completed | failed | cancelled
  // Triggered-by buckets follow the ENUM in `backup_jobs.triggered_by`:
  //   - schedule
  //   - manual_admin | manual_collector | manual_retry  (all "manual")
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT
       COUNT(*) AS total_jobs,
       SUM(CASE WHEN status IN ('pending','claimed','running','local_ready','uploading') THEN 1 ELSE 0 END) AS active,
       SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS succeeded,
       SUM(CASE WHEN status = 'failed'    THEN 1 ELSE 0 END) AS failed,
       SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled,
       SUM(CASE WHEN triggered_by = 'schedule' THEN 1 ELSE 0 END) AS scheduled_total,
       SUM(CASE WHEN triggered_by = 'schedule' AND status = 'failed' THEN 1 ELSE 0 END) AS scheduled_failed,
       SUM(CASE WHEN triggered_by <> 'schedule' THEN 1 ELSE 0 END) AS manual_total,
       SUM(CASE WHEN triggered_by <> 'schedule' AND status = 'failed' THEN 1 ELSE 0 END) AS manual_failed
     FROM backup_jobs
     WHERE scheduled_for >= ? AND scheduled_for < ?`,
    [startUtc, endUtc]
  );

  const stats = rows[0] || {};
  const totalJobs = Number(stats.total_jobs || 0);
  const activeJobs = Number(stats.active || 0);

  if (totalJobs === 0) {
    return { skipped: true, reason: "no jobs scheduled today" };
  }

  // Decide the trigger reason before claiming the lease so we don't
  // need a second DB round-trip after the claim.
  const now = new Date();
  const hhmm = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  const fallbackTime = settings.backup_completion_summary_fallback_time;

  // Cheap string-compare works because both sides are HH:MM in the
  // same local timezone — we never cross midnight here (the daily
  // tick already gates that case via per-date idempotency).
  const fallbackReached = hhmm >= fallbackTime;

  let trigger: "auto" | "fallback" | null = null;
  if (activeJobs === 0) {
    trigger = "auto";
  } else if (fallbackReached) {
    trigger = "fallback";
  }

  if (trigger === null) {
    return {
      skipped: true,
      reason: `still ${activeJobs} active jobs and before fallback time (${fallbackTime})`,
    };
  }

  // Conditional-update lease — only the caller that flipped the flag
  // gets to send. Concurrent ticks (or a manual + cron collision)
  // safely no-op.
  const acquired = await claimCompletionEmailLease(today);
  if (!acquired) {
    return { skipped: true, reason: "completion email already sent today" };
  }

  // Pull failed-server detail only now that we know we're sending —
  // saves a query on every quiet tick.
  const [failedRows] = await pool.execute<RowDataPacket[]>(
    `SELECT s.server_name, bj.triggered_by, bj.error_message
       FROM backup_jobs bj
       LEFT JOIN servers s ON s.id = bj.server_id
      WHERE bj.scheduled_for >= ? AND bj.scheduled_for < ? AND bj.status = 'failed'
      ORDER BY s.server_name`,
    [startUtc, endUtc]
  );

  const failedServers = failedRows.map((r: RowDataPacket) => ({
    serverName: r.server_name || `Server #${r.server_id ?? "?"}`,
    triggeredBy: String(r.triggered_by || "schedule"),
    error: r.error_message || "Unknown error",
  }));

  // Create/update the report row and send the digest email as soon as
  // the scheduled run finishes — not at a separate fixed time later.
  await publishDailyReport({
    sendEmail: settings.backup_send_daily_report,
  });

  const result = await sendCompletionSummaryEmail({
    reportDate: today,
    totalJobs,
    succeeded: Number(stats.succeeded || 0),
    failed: Number(stats.failed || 0),
    cancelled: Number(stats.cancelled || 0),
    scheduledTotal: Number(stats.scheduled_total || 0),
    scheduledFailed: Number(stats.scheduled_failed || 0),
    manualTotal: Number(stats.manual_total || 0),
    manualFailed: Number(stats.manual_failed || 0),
    failedServers,
    trigger,
  });

  // Release the lease on transport failure so the next tick retries.
  // "skipped" (no SMTP creds / no recipients) is intentional — flag
  // stays raised so we don't spam the same no-op every minute.
  if (!result.success && !("skipped" in result && result.skipped)) {
    await releaseCompletionEmailLease(today);
    return { sent: false, trigger, reason: "smtp send failed" };
  }

  console.log(
    `[Completion Summary] ${today} (${trigger}) — ${stats.succeeded}/${totalJobs} ok, ${stats.failed} failed`
  );

  return {
    sent: true,
    trigger,
    totalJobs,
    succeeded: Number(stats.succeeded || 0),
    failed: Number(stats.failed || 0),
  };
}
