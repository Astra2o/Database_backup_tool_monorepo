import { getLocalTodayDate } from "@/lib/local-day";
import {
  ensureTodayReportFresh,
  getBackupDashboardData,
} from "@/lib/queries/backup-dashboard";
import { BackupDashboardClient } from "./backup-dashboard-client";

export const dynamic = "force-dynamic";

export default async function BackupDashboardPage() {
  const todayDate = getLocalTodayDate();
  await ensureTodayReportFresh();
  const initialData = await getBackupDashboardData(todayDate);

  return (
    <BackupDashboardClient
      todayDate={todayDate}
      initialData={JSON.parse(JSON.stringify(initialData))}
    />
  );
}
