import {
  getJobsReadyToDispatch,
  tryClaimJobForDispatch,
  markJobDispatched,
  recordDispatchFailure,
  updateJobStatus,
  markJobAlertEmailSent,
} from "@/lib/queries/backup-jobs";
import { callAgentHealth } from "@/lib/agent-client";
import { sendJobFailureEmail } from "@/lib/backup-email";
import { pool } from "@/lib/db";
import { publishJobUpdate } from "@/lib/job-event-bus";
import { getBackupZipPassword } from "@/lib/queries/settings";

/**
 * Push-mode dispatcher.
 *
 * Single-call design (no periodic healthcheck polling). On every tick
 * Monitool finds pending backup jobs whose scheduled_for has arrived
 * and whose linked agent has finished registration, then:
 *
 *   1. Atomically increment `dispatch_attempts` and stamp
 *      `last_dispatch_at` so a sibling tick (or another Monitool
 *      instance) doesn't double-dispatch.
 *   2. Call `POST /api/v1/health` on the agent with
 *      `{ takeBackup: true, jobId, scheduledFor }`. The TLS handshake
 *      + 2xx response is the implicit liveness signal, and the agent
 *      starts the backup in the background using its locally cached
 *      engines config (Phase B). A `status: "busy"` response means the
 *      agent is currently working on another job; we leave the row
 *      pending and try again on the next cooldown window.
 *   3. On success → mark `claimed`; agent will move it forward via
 *      progress reports + final completion/failure call.
 *   4. After MAX_ATTEMPTS unsuccessful tries → mark `failed`, send the
 *      alert email. The next-day scheduler creates a fresh row, and
 *      `POST /api/agent/reconnect` rearms today's failures the moment
 *      the agent is back online.
 *
 * Phase E broadcast-mode change: the per-job HTTPS POST loop is run via
 * `Promise.allSettled` so a 100-server fleet actually fans out in one
 * tick instead of waiting one round-trip per job. The atomic claim
 * inside `tryClaimJobForDispatch` is still safe across multiple
 * Monitool instances (each row can only be claimed once per tick).
 */

const MAX_ATTEMPTS = 3;
const COOLDOWN_MINUTES = 5;

type DispatchOutcome = "dispatched" | "retried" | "failed" | "skipped";

type DispatchableJob = Awaited<ReturnType<typeof getJobsReadyToDispatch>>[number];

export async function dispatchAgentJobs() {
  const jobs = await getJobsReadyToDispatch(MAX_ATTEMPTS, COOLDOWN_MINUTES);
  if (jobs.length === 0) {
    return { dispatched: 0, retried: 0, failed: 0 };
  }

  // Snapshot the active backup zip password once per tick so every job
  // in this batch sees the same value. A rotation that lands mid-tick
  // takes effect on the next tick — that's the cleanest contract for
  // the agent (one trigger ⇒ one stable password) and avoids the
  // micro-race where two concurrent jobs in the same fan-out would
  // use different passwords for backups taken seconds apart.
  const zipPassword = await getBackupZipPassword();

  const results = await Promise.allSettled(
    jobs.map((job) => dispatchOne(job, zipPassword))
  );

  let dispatched = 0;
  let retried = 0;
  let failed = 0;

  for (const r of results) {
    if (r.status !== "fulfilled") continue;
    if (r.value === "dispatched") dispatched++;
    else if (r.value === "retried") retried++;
    else if (r.value === "failed") failed++;
  }

  if (dispatched > 0 || failed > 0 || retried > 0) {
    console.log(
      `[Agent Dispatcher] dispatched=${dispatched} retried=${retried} failed=${failed}`
    );
  }

  return { dispatched, retried, failed };
}

async function dispatchOne(
  job: DispatchableJob,
  zipPassword: string | null
): Promise<DispatchOutcome> {
  const claimed = await tryClaimJobForDispatch(job.id);
  if (!claimed) return "skipped";

  const attemptNo = job.dispatch_attempts + 1; // value after the increment

  if (
    !job.agent_endpoint_url ||
    !job.agent_cert_fingerprint ||
    !job.agent_monitool_secret_encrypted
  ) {
    return finalizeFailure(job, attemptNo, "Agent missing endpoint_url / cert_fingerprint / monitool_secret");
  }

  const agentTarget = {
    endpoint_url: job.agent_endpoint_url,
    cert_fingerprint: job.agent_cert_fingerprint,
    monitool_secret_encrypted: job.agent_monitool_secret_encrypted,
  };

  // Combined health + take-backup call. Engines are pulled from the
  // agent's local cache, not sent in the payload (Phase B). The zip
  // password (if configured) rides on the same TLS + cert-pinned
  // channel — see `docs/db-backup/agent-api.md` §A.
  const r = await callAgentHealth(agentTarget, {
    takeBackup: true,
    jobId: job.job_id,
    scheduledFor: new Date(job.scheduled_for).toISOString(),
    ...(zipPassword ? { zipPassword } : {}),
  });

  if (!r.ok) {
    const msg = `Agent unreachable (attempt ${attemptNo}/${MAX_ATTEMPTS}): ${
      r.error || `HTTP ${r.status}${r.rawBody ? ` — ${r.rawBody.slice(0, 200)}` : ""}`
    }`;
    return finalizeFailure(job, attemptNo, msg);
  }

  if (r.body?.status === "busy") {
    return finalizeFailure(job, attemptNo, `Agent busy (attempt ${attemptNo}/${MAX_ATTEMPTS})`);
  }

  await markJobDispatched(job.id);
  // pending → claimed transition for the live dashboard.
  publishJobUpdate(job.id);

  // Successful contact also refreshes the agent's last_seen_at —
  // this is how Monitool tracks liveness in the no-polling world.
  if (job.agent_id != null) {
    await pool.execute(
      "UPDATE agents SET last_seen_at = UTC_TIMESTAMP() WHERE id = ?",
      [job.agent_id]
    );
  }

  return "dispatched";
}

async function finalizeFailure(
  job: DispatchableJob,
  attemptNo: number,
  msg: string
): Promise<DispatchOutcome> {
  await recordDispatchFailure(job.id, msg);
  if (attemptNo >= MAX_ATTEMPTS) {
    await updateJobStatus(job.id, "failed", { error_message: msg });
    // Push terminal transition first; email is slower and we don't
    // want the dashboard waiting on SMTP.
    publishJobUpdate(job.id);
    await sendJobFailureEmail({
      serverName: job.server_name || `Server #${job.server_id}`,
      jobId: job.job_id,
      error: msg,
    });
    await markJobAlertEmailSent(job.id);
    return "failed";
  }
  // Retry path — only the error_message + dispatch_attempts counter
  // moved. Still worth pushing so the operator sees "Dispatch failed
  // — retry queued (n/3)" without waiting for the next snapshot.
  publishJobUpdate(job.id);
  return "retried";
}
