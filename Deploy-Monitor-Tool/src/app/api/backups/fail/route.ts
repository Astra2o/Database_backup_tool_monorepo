import { NextResponse } from "next/server";
import { verifyAgentToken } from "@/lib/auth-tokens";
import {
  getBackupJobByJobId,
  updateJobStatus,
  markJobAlertEmailSent,
} from "@/lib/queries/backup-jobs";
import { sendJobFailureEmail } from "@/lib/backup-email";
import { publishJobUpdate } from "@/lib/job-event-bus";

export async function POST(request: Request) {
  const auth = verifyAgentToken(request);
  if (!auth) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const body = await request.json();
    const { jobId, error } = body;

    if (!jobId) {
      return NextResponse.json(
        { error: "jobId is required" },
        { status: 400 }
      );
    }

    const job = await getBackupJobByJobId(jobId);
    if (!job) {
      return NextResponse.json({ error: "Job not found" }, { status: 404 });
    }

    await updateJobStatus(job.id, "failed", {
      error_message: error || "Agent reported failure",
    });
    // Push the terminal transition before the (slower) email send so
    // the dashboard doesn't lag behind by however long SMTP takes.
    publishJobUpdate(job.id);

    // Send alert email
    await sendJobFailureEmail({
      serverName: job.server_name || `Server #${job.server_id}`,
      jobId: job.job_id,
      error: error || "Unknown error",
    });
    await markJobAlertEmailSent(job.id);

    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("Backup fail error:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
