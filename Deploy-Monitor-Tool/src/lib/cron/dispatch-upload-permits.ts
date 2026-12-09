import {
  countActiveUploads,
  getJobsReadyForUploadPermit,
  recordUploadPermitFailure,
  tryClaimUploadPermit,
} from "@/lib/queries/backup-jobs";
import { callAgentUploadNow } from "@/lib/agent-client";
import { getBackupSettings } from "@/lib/queries/settings";
import { publishJobUpdate } from "@/lib/job-event-bus";

/**
 * Phase E — Upload permit dispatcher.
 *
 * The agent (Phase E) now writes its zip to local disk, calls
 * `/api/agent/backup-ready`, and waits passively for permission to
 * upload. This loop is what grants that permission, gated by a
 * sliding-window cap of `backup_upload_max_concurrent` simultaneous
 * uploads.
 *
 * Why a sliding window and not a strict batch:
 *
 *   - One slow upload can't block the rest of the fleet. Each finished
 *     upload immediately frees a slot.
 *   - Monitool's inbound chunk pipeline has bounded RAM + temp-disk
 *     overhead per upload (~15-20 MB RAM, plus the temp file). The
 *     cap is the simplest way to keep peak resource usage predictable
 *     on a 2 GB instance.
 *
 * Multi-instance safety:
 *
 *   - `tryClaimUploadPermit` is an atomic UPDATE that only flips
 *     `upload_permit_sent_at` from NULL → NOW on a `local_ready` row.
 *     If a sibling Monitool replica picked the same row this tick we
 *     get 0 affected rows and skip it.
 *   - `countActiveUploads` runs once per tick and is allowed to be
 *     slightly stale — at worst we permit one extra row beyond the
 *     cap. That's tolerable; the alternative (SELECT…FOR UPDATE) hurts
 *     write throughput on the hot table.
 *
 * Failure handling:
 *
 *   - On RPC failure (agent unreachable, timeout, body parse error)
 *     we call `recordUploadPermitFailure` which CLEARS
 *     `upload_permit_sent_at` so the next tick will retry the same
 *     job. There is no per-job attempt cap here on purpose — stuck
 *     `local_ready` rows are reaped by `cleanupStaleUploads` after
 *     the agent's silence window expires.
 *   - On agent response `status: "missing"` we record the failure
 *     and leave the row in `local_ready`. The stale reaper will pick
 *     it up shortly; we don't immediately mark `failed` because the
 *     agent's response might be racing a retry of `/backup-ready`
 *     after a process restart.
 */
export async function dispatchUploadPermits() {
  const settings = await getBackupSettings();
  const maxConcurrent = Math.max(1, settings.backup_upload_max_concurrent);

  const active = await countActiveUploads();
  const slots = Math.max(0, maxConcurrent - active);
  if (slots === 0) {
    return { granted: 0, failed: 0, active, slots };
  }

  const candidates = await getJobsReadyForUploadPermit(slots);
  if (candidates.length === 0) {
    return { granted: 0, failed: 0, active, slots };
  }

  let granted = 0;
  let failed = 0;

  const results = await Promise.allSettled(
    candidates.map(async (job) => {
      const claimed = await tryClaimUploadPermit(job.id);
      if (!claimed) return "skipped";
      // tryClaimUploadPermit flipped upload_permit_sent_at + bumped
      // upload_attempts — surface that immediately so the dashboard
      // shows "Uploading" the second the permit is granted, not on
      // the next snapshot.
      publishJobUpdate(job.id);

      if (
        !job.agent_endpoint_url ||
        !job.agent_cert_fingerprint ||
        !job.agent_monitool_secret_encrypted
      ) {
        await recordUploadPermitFailure(
          job.id,
          "Agent missing endpoint_url / cert_fingerprint / monitool_secret"
        );
        publishJobUpdate(job.id);
        return "failed";
      }

      const r = await callAgentUploadNow(
        {
          endpoint_url: job.agent_endpoint_url,
          cert_fingerprint: job.agent_cert_fingerprint,
          monitool_secret_encrypted: job.agent_monitool_secret_encrypted,
        },
        { jobId: job.job_id }
      );

      if (!r.ok) {
        const msg =
          r.error ||
          `HTTP ${r.status}${r.rawBody ? ` — ${r.rawBody.slice(0, 200)}` : ""}`;
        await recordUploadPermitFailure(
          job.id,
          `Upload-permit RPC failed (attempt ${job.upload_attempts + 1}): ${msg}`
        );
        publishJobUpdate(job.id);
        return "failed";
      }

      if (r.body?.status === "missing") {
        await recordUploadPermitFailure(
          job.id,
          `Agent reported local zip missing for job ${job.job_id}`
        );
        publishJobUpdate(job.id);
        return "failed";
      }

      return "granted";
    })
  );

  for (const res of results) {
    if (res.status !== "fulfilled") continue;
    if (res.value === "granted") granted++;
    else if (res.value === "failed") failed++;
  }

  if (granted > 0 || failed > 0) {
    console.log(
      `[Upload Permit Dispatcher] granted=${granted} failed=${failed} active=${active} cap=${maxConcurrent}`
    );
  }

  return { granted, failed, active, slots };
}
