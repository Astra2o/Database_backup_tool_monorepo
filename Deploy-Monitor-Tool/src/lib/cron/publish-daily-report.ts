import { RowDataPacket } from "mysql2";
import { getBackupSettings } from "@/lib/queries/settings";
import { getReportByDate, upsertReport } from "@/lib/queries/backup-reports";
import { sendDailyReportEmail } from "@/lib/backup-email";
import { getLocalDayWindow, getLocalDayWindowForDate } from "@/lib/local-day";
import {
  collectDailyReportData,
  type DailyReportData,
} from "@/lib/cron/collect-daily-report-data";

/**
 * Write today's backup report to `backup_reports` and optionally send
 * the digest email. Used when the scheduled run finishes (completion
 * summary path) and for manual/API regeneration.
 */
export async function publishDailyReport(options?: {
  /** Override settings.backup_send_daily_report */
  sendEmail?: boolean;
  /** Local calendar date `YYYY-MM-DD` (defaults to today). */
  reportDate?: string;
}): Promise<DailyReportData & { reportDate: string }> {
  const { date: today, startUtc, endUtc } = options?.reportDate
    ? getLocalDayWindowForDate(options.reportDate)
    : getLocalDayWindow();
  const existing = await getReportByDate(today);
  const settings = await getBackupSettings();

  const reportData = await collectDailyReportData(today, startUtc, endUtc);
  reportData.email_sent = existing?.email_sent ?? false;

  await upsertReport(reportData);

  const shouldSendEmail =
    options?.sendEmail ?? settings.backup_send_daily_report;

  if (shouldSendEmail && !reportData.email_sent) {
    const breakdown = JSON.parse(reportData.breakdown) as RowDataPacket[];

    const failures = breakdown
      .filter((r) => r.status === "failed")
      .map((r) => ({
        serverName: (r.server_name as string) || `Server #${r.server_id}`,
        error: (r.error_message as string) || "Unknown error",
      }));

    const emailResult = await sendDailyReportEmail({
      reportDate: today,
      totalServers: reportData.total_servers,
      succeeded: reportData.succeeded,
      partial: reportData.partial,
      failedJobs: reportData.failed_jobs,
      deliveryFailed: reportData.delivery_failed,
      manualCount: reportData.manual_count,
      totalSizeBytes: reportData.total_size_bytes,
      slowestServer: reportData.slowest_server_name ?? undefined,
      slowestDuration: reportData.slowest_duration_seconds ?? undefined,
      failures,
      partials: [],
    });

    if (
      emailResult.success &&
      !("skipped" in emailResult && emailResult.skipped)
    ) {
      reportData.email_sent = true;
      await upsertReport(reportData);
    }
  }

  return { ...reportData, reportDate: today };
}
