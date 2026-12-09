import { getLocalDayWindowForDate, getLocalTodayDate } from "@/lib/local-day";
import { getJobStatsForDay } from "@/lib/queries/backup-jobs";
import { getBackupStatsForDay } from "@/lib/queries/backups";
import { getReportByDate, isReportStale } from "@/lib/queries/backup-reports";
import { getCollectors } from "@/lib/queries/collectors";
import { publishDailyReport } from "@/lib/cron/publish-daily-report";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidDashboardDate(date: string): boolean {
  if (!DATE_RE.test(date)) return false;
  const [y, m, d] = date.split("-").map(Number);
  const parsed = new Date(y, m - 1, d);
  return (
    parsed.getFullYear() === y &&
    parsed.getMonth() === m - 1 &&
    parsed.getDate() === d
  );
}

/**
 * Recalculate today's saved report when it is missing or older than
 * 30 minutes. Used on dashboard page load and manual refresh.
 */
export async function ensureTodayReportFresh(): Promise<boolean> {
  const today = getLocalTodayDate();
  const existing = await getReportByDate(today);
  if (!isReportStale(existing)) return false;
  await publishDailyReport({ sendEmail: false, reportDate: today });
  return true;
}

export async function getBackupDashboardData(date: string) {
  const safeDate = isValidDashboardDate(date) ? date : getLocalTodayDate();
  const { startUtc, endUtc } = getLocalDayWindowForDate(safeDate);

  const [jobStats, backupStats, collectors, report] = await Promise.all([
    getJobStatsForDay(startUtc, endUtc),
    getBackupStatsForDay(startUtc, endUtc),
    getCollectors(),
    getReportByDate(safeDate),
  ]);

  return {
    date: safeDate,
    jobStats,
    backupStats,
    collectors,
    report,
  };
}
