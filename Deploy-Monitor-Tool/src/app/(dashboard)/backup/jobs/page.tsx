import { getBackupJobs } from "@/lib/queries/backup-jobs";
import { JobsClient } from "./jobs-client";

export const dynamic = "force-dynamic";

export default async function BackupJobsPage() {
  const jobs = await getBackupJobs();

  return <JobsClient jobs={JSON.parse(JSON.stringify(jobs))} />;
}
