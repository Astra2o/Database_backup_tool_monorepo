import { getBackupSettings } from "@/lib/queries/settings";
import {
  getReportByDate,
  markEodRefreshed,
  wasEodRefreshedToday,
} from "@/lib/queries/backup-reports";
import { getLocalDayWindow } from "@/lib/local-day";
import { publishDailyReport } from "@/lib/cron/publish-daily-report";

/**
 * End-of-day report refresh — runs at `backup_daily_report_time`
 * (default 23:59). Re-aggregates the full local day so manual runs
 * and late deliveries are captured in the Reports UI. Does not send
 * a second email if the completion-summary path already sent one.
 */
export async function runBackupDailyReport() {
  const { date: today } = getLocalDayWindow();
  const existing = await getReportByDate(today);

  if (wasEodRefreshedToday(existing)) {
    return { skipped: true, reason: "End-of-day report refresh already done" };
  }

  const settings = await getBackupSettings();
  const reportData = await publishDailyReport({
    // Fallback digest if completion summary was disabled or never fired.
    sendEmail:
      settings.backup_send_daily_report && !(existing?.email_sent ?? false),
  });

  await markEodRefreshed(today);

  console.log(
    `[Daily Report] EOD refresh ${today}: ${reportData.succeeded}/${reportData.total_servers} succeeded, ${reportData.failed_jobs} failed, ${reportData.partial} partial`
  );

  return reportData;
}
