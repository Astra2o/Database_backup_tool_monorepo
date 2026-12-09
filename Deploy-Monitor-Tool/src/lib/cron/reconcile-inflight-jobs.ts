import {
  getJobsNeedingReconcile,
  markJobAlertEmailSent,
  markJobLocalReady,
  touchJobProgress,
  updateJobStatus,
} from "@/lib/queries/backup-jobs";
import { callAgentJobStatus } from "@/lib/agent-client";
import { sendJobFailureEmail } from "@/lib/backup-email";
import { publishJobUpdate } from "@/lib/job-event-bus";

/**
 * Phase F — stuck `claimed` job reconciliation.
 *
 * The push pipeline (Phases A–E) breaks in exactly one way: the agent
 * finishes its local work (dump + zip) but every callback to Monitool
 * (`/api/agent/backup-ready`, `/api/agent/progress`, …) fails because
 * Monitool was being redeployed, a route was renamed, the network
 * blipped, etc. The row therefore stays `status='claimed'` forever
 * and the rest of the state machine starves until
 * `cleanupStaleUploads` finally fails it after 30 minutes.
 *
 * This loop pulls `GET /api/v1/jobs/{jobId}/status` from the agent
 * for any row that has been sitting in `claimed` for > 5 minutes
 * without a fresh progress report, and applies whatever transition
 * the agent's answer warrants. See `docs/db-backup/agent-api.md` §D
 * and the "Phase F job reconciliation" subsection of "Dispatch /
 * retry behaviour" for the full contract.
 *
 * Scope is deliberately narrow:
 *   - only `status='claimed'` rows (other states have dedicated owners)
 *   - only when the agent is genuinely silent (no progress reports
 *     in 5 min) — if it IS reporting progress, it can reach
 *     `/api/agent/backup-ready` too
 *   - never updates `last_seen_at` — this is state reconciliation,
 *     not liveness probing
 *
 * Multi-instance safety:
 *   - `markJobLocalReady` is idempotent (status guard `IN ('claimed',
 *     'running','local_ready')` plus same-value writes), so a sibling
 *     replica applying the same rescue is a no-op.
 *   - `updateJobStatus(id, 'failed')` + `sendJobFailureEmail` follow
 *     the same pattern as `dispatchAgentJobs` — duplicate emails on
 *     simultaneous fan-out across replicas are theoretically possible
 *     but the existing alert-on-failure paths already accept that
 *     risk; we don't introduce a new pattern here.
 *   - `touchJobProgress` is a single UPDATE with no semantic effect
 *     beyond freshness — racing it is harmless.
 */

type ReconcileOutcome =
  | "rescued"     // agent had local zip ready; we re-applied markJobLocalReady
  | "failed"      // agent reported fatal error (or didn't know about jobId)
  | "touched"     // agent still working; we refreshed progress_updated_at
  | "skipped";    // network / TLS / timeout — leave for the 30-min stale reaper

type ReconcileCandidate = Awaited<
  ReturnType<typeof getJobsNeedingReconcile>
>[number];

export async function reconcileInflightJobs() {
  const candidates = await getJobsNeedingReconcile();
  if (candidates.length === 0) {
    return { rescued: 0, failed: 0, touched: 0, skipped: 0 };
  }

  const results = await Promise.allSettled(
    candidates.map((job) => reconcileOne(job))
  );

  let rescued = 0;
  let failed = 0;
  let touched = 0;
  let skipped = 0;

  for (const r of results) {
    if (r.status !== "fulfilled") {
      // An unexpected throw counts as skipped — the row stays
      // `claimed` and we'll try again on the next tick. The 30-min
      // stale reaper is the ultimate backstop.
      skipped++;
      continue;
    }
    if (r.value === "rescued") rescued++;
    else if (r.value === "failed") failed++;
    else if (r.value === "touched") touched++;
    else skipped++;
  }

  if (rescued > 0 || failed > 0) {
    console.log(
      `[Reconcile Inflight] rescued=${rescued} failed=${failed} touched=${touched} skipped=${skipped}`
    );
  }

  return { rescued, failed, touched, skipped };
}

async function reconcileOne(job: ReconcileCandidate): Promise<ReconcileOutcome> {
  // Defensive — `getJobsNeedingReconcile` already filters these out
  // (the SQL requires `bj.agent_id = a.id` and non-null endpoint /
  // fingerprint / secret), but TypeScript doesn't know that and the
  // alternative is non-null assertions everywhere. Belt-and-braces.
  if (
    job.agent_id == null ||
    !job.agent_endpoint_url ||
    !job.agent_cert_fingerprint ||
    !job.agent_monitool_secret_encrypted
  ) {
    return "skipped";
  }

  const r = await callAgentJobStatus(
    {
      endpoint_url: job.agent_endpoint_url,
      cert_fingerprint: job.agent_cert_fingerprint,
      monitool_secret_encrypted: job.agent_monitool_secret_encrypted,
    },
    job.job_id
  );

  // Network unreachable / TLS error / timeout. Don't double-count
  // against the row — `cleanupStaleUploads` (30-min agent-silence
  // reaper) already owns the "agent disappeared" path.
  if (!r.ok && r.status === 0) {
    return "skipped";
  }

  // 404: agent has no record of this jobId at all (process crash
  // before persist, log file lost, etc.). Treat as terminal — we'll
  // never get a successful answer for this row, no point retrying.
  if (r.status === 404) {
    return finalizeFailure(
      job,
      "Agent has no record of this job (likely crashed before persisting the job log)"
    );
  }

  // Any other non-2xx (5xx, parse failure, etc.) — same treatment as
  // unreachable. Try again next tick.
  if (!r.ok || !r.body) {
    return "skipped";
  }

  const s = r.body;

  // Fatal local failure reported by the agent (DB conn refused,
  // mysqldump exit code, disk full, etc.). Mark the job failed and
  // alert the operator — the agent isn't going to retry.
  if (s.state === "error_fatal" || s.lastError?.fatal === true) {
    const code = s.lastError?.code ?? "AGENT_ERROR";
    const detail = s.lastError?.message ?? "Agent reported a fatal error";
    return finalizeFailure(job, `${code}: ${detail}`);
  }

  // The whole reason this loop exists: agent has the local zip ready
  // but the `/api/agent/backup-ready` callback never made it. Apply
  // the same DB transition the route handler would have applied.
  // `markJobLocalReady` is idempotent, so racing replicas converge.
  if (s.state === "local_ready") {
    if (!s.manifest) {
      // Agent is in a weird state — claims local_ready but didn't
      // ship the manifest. Don't fabricate one; touch the timestamp
      // and try again next tick.
      await touchJobProgress(job.id);
      return "touched";
    }
    const result = await markJobLocalReady(job.job_id, job.agent_id, {
      sizeBytes: s.manifest.sizeBytes,
      sha256: s.manifest.sha256,
      dbCount: s.manifest.dbCount ?? null,
      partial: s.manifest.partial ?? false,
      partialReason: s.manifest.partialReason ?? null,
    });
    if (result.updated && result.id != null) {
      // Push the claimed → local_ready transition immediately so any
      // open dashboards reflect the rescue without waiting for the
      // next snapshot. The upload-permit dispatcher will do its own
      // `publishJobUpdate` when it grants the permit.
      publishJobUpdate(result.id);
      return "rescued";
    }
    // markJobLocalReady's WHERE clause didn't match (race with
    // another replica or with the real `/api/agent/backup-ready`
    // landing in the same tick). Either way the job has moved on —
    // no further action needed.
    return "touched";
  }

  // Agent is still working (`running`) or has moved past `claimed`
  // on its end (`uploading` / `done`) but our row hasn't caught up
  // yet. Out of scope per the Phase F contract — refresh the
  // freshness stamp so we don't re-poll on the next tick.
  await touchJobProgress(job.id);
  return "touched";
}

async function finalizeFailure(
  job: ReconcileCandidate,
  errorMessage: string
): Promise<ReconcileOutcome> {
  await updateJobStatus(job.id, "failed", { error_message: errorMessage });
  // Push terminal transition first — email work is slow and we don't
  // want the dashboard staring at a stale `claimed` while SMTP runs.
  publishJobUpdate(job.id);
  try {
    await sendJobFailureEmail({
      serverName: job.server_name || `Server #${job.server_id}`,
      jobId: job.job_id,
      error: errorMessage,
    });
    await markJobAlertEmailSent(job.id);
  } catch (err) {
    console.error(
      `[Reconcile Inflight] Failed to send failure email for job ${job.job_id}:`,
      err
    );
  }
  return "failed";
}
