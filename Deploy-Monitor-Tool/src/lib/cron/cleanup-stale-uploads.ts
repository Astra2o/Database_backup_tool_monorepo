import { getStaleUploads, updateUploadStatus } from "@/lib/queries/backup-uploads";
import {
  markJobAlertEmailSent,
  reapStaleLocalReadyJobs,
  updateJobStatus,
} from "@/lib/queries/backup-jobs";
import { deleteUploadDir } from "@/lib/storage";
import { sendJobFailureEmail } from "@/lib/backup-email";
import { publishJobUpdate } from "@/lib/job-event-bus";

const STALE_THRESHOLD_HOURS = 6;
/**
 * Phase E — how long Monitool waits without an agent heartbeat before
 * giving up on a `local_ready` job. The agent's local zip is presumed
 * lost when the host has been silent this long, so the safest recovery
 * is to fail the job (operator gets an alert) and let tomorrow's
 * schedule re-trigger from scratch.
 */
const LOCAL_READY_AGENT_SILENCE_MINUTES = 30;

export async function cleanupStaleUploads() {
  const staleUploads = await getStaleUploads(STALE_THRESHOLD_HOURS);

  let cleaned = 0;

  for (const upload of staleUploads) {
    try {
      await updateUploadStatus(upload.upload_id, "failed");

      await updateJobStatus(upload.job_id, "failed", {
        error_message: `Upload timed out after ${STALE_THRESHOLD_HOURS} hours (${upload.received_chunks}/${upload.total_chunks} chunks received)`,
      });
      publishJobUpdate(upload.job_id);

      await deleteUploadDir(upload.upload_id);

      await sendJobFailureEmail({
        serverName: `Job #${upload.job_id}`,
        jobId: String(upload.job_id),
        error: `Upload timed out (${upload.received_chunks}/${upload.total_chunks} chunks)`,
      });
      await markJobAlertEmailSent(upload.job_id);

      cleaned++;
    } catch (err) {
      console.error(`Failed to cleanup stale upload ${upload.upload_id}:`, err);
    }
  }

  // Phase E sweep — fail `local_ready` jobs whose agent disappeared
  // before the upload permit could be honoured. Done in the same cron
  // because both situations are "Monitool gave up waiting for the
  // agent" cases and a single 10-minute cadence is sufficient.
  let localReadyReaped = 0;
  try {
    const reaped = await reapStaleLocalReadyJobs(LOCAL_READY_AGENT_SILENCE_MINUTES);
    for (const job of reaped) {
      // Push the terminal transition right away — the email work
      // below may take seconds, and we don't want the dashboard
      // staring at a stale `local_ready` until it finishes.
      publishJobUpdate(job.id);
      try {
        await sendJobFailureEmail({
          serverName: job.server_name || `Server #${job.server_id}`,
          jobId: job.job_id,
          error: job.error_message,
        });
        await markJobAlertEmailSent(job.id);
      } catch (err) {
        console.error(
          `Failed to send local_ready failure email for job ${job.job_id}:`,
          err
        );
      }
    }
    localReadyReaped = reaped.length;
  } catch (err) {
    console.error("[Stale Upload Cleanup] local_ready sweep failed:", err);
  }

  if (cleaned > 0 || localReadyReaped > 0) {
    console.log(
      `[Stale Upload Cleanup] Cleaned ${cleaned} stale uploads, reaped ${localReadyReaped} silent local_ready jobs`
    );
  }

  return { cleaned, localReadyReaped };
}
