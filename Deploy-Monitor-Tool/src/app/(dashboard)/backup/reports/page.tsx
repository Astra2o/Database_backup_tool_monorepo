import { getReports } from "@/lib/queries/backup-reports";
import { ReportsClient } from "./reports-client";

export const dynamic = "force-dynamic";

export default async function BackupReportsPage() {
  const reports = await getReports();

  return <ReportsClient reports={JSON.parse(JSON.stringify(reports))} />;
}
