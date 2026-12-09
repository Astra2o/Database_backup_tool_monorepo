import { pool } from "@/lib/db";
import {
  BackupConnectorDownloadRow,
  BackupDeliveryAttemptRow,
  BackupJobRow,
  BackupRow,
} from "@/lib/types";
import { getLedgerForBackup } from "@/lib/queries/backup-connector-downloads";
import { ResultSetHeader, RowDataPacket } from "mysql2";

export interface BackupJobFilters {
  status?: string;
  serverId?: number;
  triggeredBy?: string;
  dateFrom?: string;
  dateTo?: string;
}

export async function getBackupJobs(filters?: BackupJobFilters) {
  let query = `
    SELECT bj.*, s.server_name, s.project_label, a.hostname as agent_hostname, u.name as triggered_by_user_name
    FROM backup_jobs bj
    LEFT JOIN servers s ON bj.server_id = s.id
    LEFT JOIN agents a ON bj.agent_id = a.id
    LEFT JOIN users u ON bj.triggered_by_user_id = u.id
    WHERE 1=1
  `;
  const params: (string | number)[] = [];

  if (filters?.status) {
    query += " AND bj.status = ?";
    params.push(filters.status);
  }
  if (filters?.serverId) {
    query += " AND bj.server_id = ?";
    params.push(filters.serverId);
  }
  if (filters?.triggeredBy) {
    query += " AND bj.triggered_by = ?";
    params.push(filters.triggeredBy);
  }
  if (filters?.dateFrom) {
    query += " AND DATE(bj.scheduled_for) >= ?";
    params.push(filters.dateFrom);
  }
  if (filters?.dateTo) {
    query += " AND DATE(bj.scheduled_for) <= ?";
    params.push(filters.dateTo);
  }

  query += " ORDER BY bj.scheduled_for DESC LIMIT 500";

  const [rows] = await pool.execute<BackupJobRow[]>(query, params);
  return rows;
}

export async function getBackupJobById(id: number) {
  const [rows] = await pool.execute<BackupJobRow[]>(
    `SELECT bj.*, s.server_name, s.project_label, a.hostname as agent_hostname, u.name as triggered_by_user_name
     FROM backup_jobs bj
     LEFT JOIN servers s ON bj.server_id = s.id
     LEFT JOIN agents a ON bj.agent_id = a.id
     LEFT JOIN users u ON bj.triggered_by_user_id = u.id
     WHERE bj.id = ? LIMIT 1`,
    [id]
  );
  return rows[0] || null;
}

export async function getBackupJobByJobId(jobId: string) {
  const [rows] = await pool.execute<BackupJobRow[]>(
    "SELECT * FROM backup_jobs WHERE job_id = ? LIMIT 1",
    [jobId]
  );
  return rows[0] || null;
}

export async function createBackupJob(data: {
  job_id: string;
  agent_id: number | null;
  server_id: number;
  engines_snapshot: string;
  scheduled_for: string;
  triggered_by: string;
  triggered_by_user_id?: number | null;
  triggered_by_collector_id?: number | null;
}) {
  const [result] = await pool.execute<ResultSetHeader>(
    `INSERT INTO backup_jobs (job_id, agent_id, server_id, engines_snapshot, scheduled_for, triggered_by, triggered_by_user_id, triggered_by_collector_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      data.job_id,
      data.agent_id,
      data.server_id,
      data.engines_snapshot,
      data.scheduled_for,
      data.triggered_by,
      data.triggered_by_user_id || null,
      data.triggered_by_collector_id || null,
    ]
  );
  return result.insertId;
}

export async function updateJobStatus(
  id: number,
  status: string,
  extra?: Record<string, unknown>
) {
  const fields = ["status = ?"];
  const values: (string | number | null)[] = [status];

  if (status === "claimed") {
    fields.push("claimed_at = UTC_TIMESTAMP()");
  } else if (status === "running") {
    fields.push("started_at = UTC_TIMESTAMP()");
  } else if (status === "completed" || status === "failed") {
    fields.push("completed_at = UTC_TIMESTAMP()");
  }

  if (extra?.error_message !== undefined) {
    fields.push("error_message = ?");
    values.push(extra.error_message as string | null);
  }

  values.push(id);
  await pool.execute(
    `UPDATE backup_jobs SET ${fields.join(", ")} WHERE id = ?`,
    values
  );
}

/**
 * Returns pending jobs that are ready to be dispatched to their agent:
 *  - scheduled_for has arrived (UTC),
 *  - dispatch_attempts is below the cap,
 *  - either never attempted or the cooldown window has elapsed,
 *  - the linked agent is fully registered.
 *
 * Each row carries the agent connection details so the dispatcher can call
 * the agent without an extra round-trip.
 */
export async function getJobsReadyToDispatch(
  maxAttempts: number,
  cooldownMinutes: number
): Promise<BackupJobRow[]> {
  const [rows] = await pool.execute<BackupJobRow[]>(
    `SELECT bj.*,
            s.server_name, s.project_label,
            a.hostname AS agent_hostname,
            a.endpoint_url AS agent_endpoint_url,
            a.cert_fingerprint AS agent_cert_fingerprint,
            a.monitool_secret_encrypted AS agent_monitool_secret_encrypted
     FROM backup_jobs bj
     INNER JOIN servers s ON bj.server_id = s.id
     INNER JOIN agents a ON s.agent_id = a.id
     WHERE bj.status = 'pending'
       AND bj.scheduled_for <= UTC_TIMESTAMP()
       AND bj.dispatch_attempts < ?
       AND (bj.last_dispatch_at IS NULL
            OR bj.last_dispatch_at <= DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? MINUTE))
       AND a.is_active = 1
       AND a.deleted_at IS NULL
       AND s.deleted_at IS NULL
       AND a.endpoint_url IS NOT NULL
       AND a.monitool_secret_encrypted IS NOT NULL
     ORDER BY bj.scheduled_for ASC
     LIMIT 200`,
    [maxAttempts, cooldownMinutes]
  );
  return rows;
}

/**
 * Atomic, concurrency-safe "claim" used by the push dispatcher.
 * Returns the number of rows actually claimed (0 or 1) — if another
 * Monitool instance picked the same job, we get 0 and skip.
 */
export async function tryClaimJobForDispatch(jobId: number): Promise<boolean> {
  const [result] = await pool.execute<ResultSetHeader>(
    `UPDATE backup_jobs
       SET dispatch_attempts = dispatch_attempts + 1,
           last_dispatch_at = UTC_TIMESTAMP()
     WHERE id = ? AND status = 'pending'`,
    [jobId]
  );
  return result.affectedRows === 1;
}

/**
 * Marks a job as successfully accepted by its agent — moves it to 'claimed'
 * so the dispatcher won't pick it up again. Agent will move it forward
 * (running → uploading → completed) via the existing endpoints.
 */
export async function markJobDispatched(jobId: number) {
  await pool.execute(
    `UPDATE backup_jobs
       SET status = 'claimed', claimed_at = UTC_TIMESTAMP()
     WHERE id = ?`,
    [jobId]
  );
}

/**
 * Records the latest dispatch failure on a job. If the attempt cap is
 * exhausted, the caller should additionally transition the job to 'failed'
 * via `updateJobStatus`.
 */
export async function recordDispatchFailure(
  jobId: number,
  errorMessage: string
) {
  await pool.execute(
    `UPDATE backup_jobs SET error_message = ? WHERE id = ?`,
    [errorMessage, jobId]
  );
}

export type ProgressState =
  | "queued"
  | "connecting"
  | "dumping"
  | "compressing"
  | "local_ready"
  | "uploading"
  | "done"
  | "error";

/**
 * Record an agent's progress report on a job. Used by
 * `POST /api/agent/progress`. The transition rules:
 *   - first non-`queued` state implicitly marks the job 'running' and
 *     stamps `started_at` if it wasn't already set,
 *   - `state: 'done'` does NOT terminate the job here — completion is
 *     finalised by `/api/backups/complete` so the chunk pipeline stays
 *     authoritative,
 *   - `state: 'error'` doesn't terminate the job either; that's the job
 *     of `/api/backups/fail`.
 *
 * The agent → job relationship is enforced by `job_id` (a UUID) plus an
 * `agent_id` match, so a compromised token can only mutate its own
 * jobs.
 */
export async function updateJobProgress(
  jobUuid: string,
  agentDbId: number,
  data: {
    state: ProgressState;
    percent?: number | null;
    current?: string | null;
    message?: string | null;
  }
): Promise<{ updated: boolean; id: number | null }> {
  const fields = [
    "progress_state = ?",
    "progress_percent = ?",
    "progress_current = ?",
    "progress_message = ?",
    "progress_updated_at = UTC_TIMESTAMP()",
  ];
  const values: (string | number | null)[] = [
    data.state,
    data.percent ?? null,
    data.current ?? null,
    data.message ?? null,
  ];

  // First non-queued report transitions the job to 'running' and sets
  // started_at if the dispatcher hadn't already.
  if (data.state !== "queued") {
    fields.push(
      "status = CASE WHEN status IN ('claimed','pending') THEN 'running' ELSE status END",
      "started_at = COALESCE(started_at, UTC_TIMESTAMP())"
    );
  }

  values.push(jobUuid, agentDbId);

  const [result] = await pool.execute<ResultSetHeader>(
    `UPDATE backup_jobs SET ${fields.join(", ")}
     WHERE job_id = ? AND agent_id = ?`,
    values
  );
  if (result.affectedRows !== 1) return { updated: false, id: null };

  // Cheap PK lookup so the caller can fire a `publishJobUpdate(id)`
  // without a second UUID round-trip from each API route.
  const [idRows] = await pool.execute<(RowDataPacket & { id: number })[]>(
    "SELECT id FROM backup_jobs WHERE job_id = ? AND agent_id = ? LIMIT 1",
    [jobUuid, agentDbId]
  );
  return { updated: true, id: idRows[0]?.id ?? null };
}

/**
 * On agent reconnect: find today's failed jobs for this agent's server and
 * reset them to 'pending' with fresh dispatch counters so the dispatcher
 * picks them up on the next tick.
 *
 * Phase E: also rearm today's `local_ready` jobs whose local zip would
 * have been lost when the agent restarted. The agent has no way to
 * preserve a half-uploaded zip across reboots (the queue dir is
 * transient by design) so the safest recovery is to dump again. Any
 * uploads already in flight (`status = 'uploading'`) are left alone —
 * the chunk pipeline is resumable and the agent's reconnect handler
 * will re-issue chunks as needed.
 *
 * Returns the number of jobs rearmed.
 */
export async function rearmTodayFailedJobsForAgent(
  agentId: string
): Promise<{ count: number; ids: number[] }> {
  // SELECT first so the caller can publish a `job-update` event for
  // each row that actually got reset. The two queries together aren't
  // atomic, but the worst case is a status race (a job changes state
  // between SELECT and UPDATE and we publish a stale id) — the SSE
  // route re-queries the DB on receiving the event, so the dashboard
  // sees the truth either way.
  const [candidates] = await pool.execute<(RowDataPacket & { id: number })[]>(
    `SELECT bj.id
       FROM backup_jobs bj
       INNER JOIN servers s ON bj.server_id = s.id
       INNER JOIN agents a ON s.agent_id = a.id
      WHERE a.agent_id = ?
        AND bj.status IN ('failed','local_ready')
        AND DATE(bj.scheduled_for) = DATE(UTC_TIMESTAMP())`,
    [agentId]
  );

  const [result] = await pool.execute<ResultSetHeader>(
    `UPDATE backup_jobs bj
     INNER JOIN servers s ON bj.server_id = s.id
     INNER JOIN agents a ON s.agent_id = a.id
     SET bj.status = 'pending',
         bj.dispatch_attempts = 0,
         bj.last_dispatch_at = NULL,
         bj.error_message = NULL,
         bj.local_ready_at = NULL,
         bj.local_size_bytes = NULL,
         bj.local_sha256 = NULL,
         bj.local_partial = 0,
         bj.local_partial_reason = NULL,
         bj.local_db_count = NULL,
         bj.upload_permit_sent_at = NULL,
         bj.upload_attempts = 0
     WHERE a.agent_id = ?
       AND bj.status IN ('failed','local_ready')
       AND DATE(bj.scheduled_for) = DATE(UTC_TIMESTAMP())`,
    [agentId]
  );
  return {
    count: result.affectedRows,
    ids: candidates.map((r) => r.id),
  };
}

export async function getTodayJobStats() {
  const { getLocalDayWindow } = await import("@/lib/local-day");
  const { startUtc, endUtc } = getLocalDayWindow();
  return getJobStatsForDay(startUtc, endUtc);
}

export async function getJobStatsForDay(startUtc: string, endUtc: string) {
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT
      COUNT(*) as total,
      SUM(CASE WHEN status = 'pending' AND scheduled_for > UTC_TIMESTAMP() THEN 1 ELSE 0 END) as scheduled,
      SUM(CASE WHEN status IN ('claimed','running','local_ready','uploading') THEN 1 ELSE 0 END) as in_progress,
      SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as completed,
      SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failed,
      SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) as cancelled,
      SUM(CASE WHEN triggered_by != 'schedule' THEN 1 ELSE 0 END) as manual
    FROM backup_jobs
    WHERE scheduled_for >= ? AND scheduled_for < ?`,
    [startUtc, endUtc]
  );
  return rows[0];
}

// ---------------------------------------------------------------------------
// Phase F — live-event SSE feed for the admin dashboard
// ---------------------------------------------------------------------------

/**
 * Statuses considered "in flight" by the live-event feed. Once a job
 * leaves this set (completed / failed / cancelled) the SSE hook stops
 * streaming for it.
 */
export const ACTIVE_JOB_STATUSES = [
  "pending",
  "claimed",
  "running",
  "local_ready",
  "uploading",
] as const;

export interface JobLiveSnapshot extends RowDataPacket {
  id: number;
  job_id: string;
  server_id: number;
  status: string;
  triggered_by: string;
  error_message: string | null;
  dispatch_attempts: number;
  last_dispatch_at: Date | null;
  progress_state: string | null;
  progress_percent: number | null;
  progress_current: string | null;
  progress_message: string | null;
  progress_updated_at: Date | null;
  scheduled_for: Date;
  claimed_at: Date | null;
  started_at: Date | null;
  local_ready_at: Date | null;
  upload_permit_sent_at: Date | null;
  completed_at: Date | null;
  local_size_bytes: number | null;
  upload_attempts: number;
  server_name: string | null;
  project_label: string | null;
  agent_hostname: string | null;
  // Upload chunk pipeline (joined from backup_uploads — latest row per job).
  upload_total_chunks: number | null;
  upload_received_chunks: number | null;
  upload_expected_size_bytes: number | null;
  upload_status: string | null;
  upload_updated_at: Date | null;
}

/**
 * Fetch a slim, SSE-friendly snapshot for a set of jobs in a single
 * round-trip. Used by the live-event feed at `/api/admin/job-events`
 * — the route polls this every 10 s while there are active watchers
 * and pushes the result down as a `snapshot` SSE event.
 *
 * Returns rows in the same order as `jobIds` so the consumer can map
 * straight back. Missing IDs (e.g. just-deleted jobs) are silently
 * dropped — the SSE handler treats the absence as "this job is gone".
 *
 * The LEFT JOIN against `backup_uploads` picks the *latest* upload row
 * per job (an agent can in theory open multiple upload sessions across
 * retries) using a correlated sub-select instead of `GROUP BY` so the
 * MySQL ONLY_FULL_GROUP_BY mode doesn't reject the query.
 */
export async function getJobLiveSnapshots(
  jobIds: number[]
): Promise<JobLiveSnapshot[]> {
  if (jobIds.length === 0) return [];
  // Cap so a buggy client can't make us scan the entire table — the
  // SSE route also clamps but defence-in-depth.
  const capped = jobIds.slice(0, 200);
  const placeholders = capped.map(() => "?").join(",");

  const [rows] = await pool.execute<JobLiveSnapshot[]>(
    `SELECT bj.id, bj.job_id, bj.server_id, bj.status, bj.triggered_by,
            bj.error_message,
            bj.dispatch_attempts, bj.last_dispatch_at,
            bj.progress_state, bj.progress_percent, bj.progress_current,
            bj.progress_message, bj.progress_updated_at,
            bj.scheduled_for, bj.claimed_at, bj.started_at,
            bj.local_ready_at, bj.upload_permit_sent_at, bj.completed_at,
            bj.local_size_bytes, bj.upload_attempts,
            s.server_name, s.project_label,
            a.hostname AS agent_hostname,
            bu.total_chunks      AS upload_total_chunks,
            bu.received_chunks   AS upload_received_chunks,
            bu.expected_size_bytes AS upload_expected_size_bytes,
            bu.status            AS upload_status,
            bu.updated_at        AS upload_updated_at
       FROM backup_jobs bj
       LEFT JOIN servers s ON bj.server_id = s.id
       LEFT JOIN agents a ON bj.agent_id = a.id
       LEFT JOIN backup_uploads bu
              ON bu.job_id = bj.id
             AND bu.id = (
               SELECT MAX(id) FROM backup_uploads WHERE job_id = bj.id
             )
      WHERE bj.id IN (${placeholders})`,
    capped
  );
  return rows;
}

/**
 * Active (in-flight) jobs for a single server — anything that isn't
 * yet in a terminal state. Drives the "Active Jobs" panel on the
 * agent detail page so the operator can see live progress without
 * leaving the screen. Capped at 20 because a single server should
 * almost never have more than one or two in flight at a time;
 * anything beyond that is a sign of a stuck dispatcher.
 */
export async function getActiveJobsForServer(
  serverId: number,
  limit = 20
): Promise<BackupJobRow[]> {
  const safeLimit = Math.min(Math.max(1, Math.floor(Number(limit) || 20)), 100);
  const [rows] = await pool.execute<BackupJobRow[]>(
    `SELECT bj.*, s.server_name, s.project_label,
            a.hostname AS agent_hostname,
            u.name AS triggered_by_user_name
       FROM backup_jobs bj
       LEFT JOIN servers s ON bj.server_id = s.id
       LEFT JOIN agents a ON bj.agent_id = a.id
       LEFT JOIN users u ON bj.triggered_by_user_id = u.id
      WHERE bj.server_id = ?
        AND bj.status IN ('pending','claimed','running','local_ready','uploading')
      ORDER BY bj.scheduled_for ASC
      LIMIT ${safeLimit}`,
    [serverId]
  );
  return rows;
}

/**
 * Recent failed dispatch / run attempts for a single server. Surfaced
 * on the per-agent detail page so the operator can see *why* a backup
 * never produced a file (vs. a `partial` entry in the backups table,
 * which means the file did come through but with caveats).
 */
export async function getRecentFailedJobsForServer(
  serverId: number,
  limit = 10
) {
  // See getRecentBackupsForServer — mysql2's `execute` chokes on
  // `LIMIT ?` against some MySQL builds. Limit is internal, so we
  // clamp and inline it.
  const safeLimit = Math.min(Math.max(1, Math.floor(Number(limit) || 10)), 100);
  const [rows] = await pool.execute<BackupJobRow[]>(
    `SELECT bj.*, u.name as triggered_by_user_name
     FROM backup_jobs bj
     LEFT JOIN users u ON bj.triggered_by_user_id = u.id
     WHERE bj.server_id = ?
       AND bj.status = 'failed'
     ORDER BY bj.created_at DESC
     LIMIT ${safeLimit}`,
    [serverId]
  );
  return rows;
}

/**
 * The next still-pending job for a server — i.e. the one the
 * dispatcher will fire as soon as `scheduled_for` arrives. Drives the
 * "Scheduled Backup" line on the agent detail page so operators can
 * see *when* the next run will happen without leaving the screen.
 */
export async function getNextScheduledJobForServer(serverId: number) {
  const [rows] = await pool.execute<BackupJobRow[]>(
    `SELECT bj.*, u.name as triggered_by_user_name
     FROM backup_jobs bj
     LEFT JOIN users u ON bj.triggered_by_user_id = u.id
     WHERE bj.server_id = ?
       AND bj.status = 'pending'
     ORDER BY bj.scheduled_for ASC
     LIMIT 1`,
    [serverId]
  );
  return rows[0] || null;
}

export async function hasActiveJobForServer(serverId: number): Promise<{ exists: boolean; jobId?: string }> {
  const [rows] = await pool.execute<BackupJobRow[]>(
    "SELECT job_id FROM backup_jobs WHERE server_id = ? AND status IN ('pending','claimed','running','local_ready','uploading') LIMIT 1",
    [serverId]
  );
  if (rows.length > 0) {
    return { exists: true, jobId: rows[0].job_id };
  }
  return { exists: false };
}

export async function hasTodayScheduledJobs(): Promise<boolean> {
  const [rows] = await pool.execute<RowDataPacket[]>(
    "SELECT COUNT(*) as cnt FROM backup_jobs WHERE DATE(scheduled_for) = DATE(UTC_TIMESTAMP()) AND triggered_by = 'schedule'"
  );
  return (rows[0]?.cnt || 0) > 0;
}

/**
 * Stamp the time we sent (or tried to send) a failure-alert email for this
 * job. Surfaced in the Jobs detail modal so operators can see whether
 * recipients have already been notified. Callers should invoke this right
 * after `sendJobFailureEmail` returns, regardless of whether SMTP was
 * skipped — the timestamp records the *decision* to alert, not delivery.
 */
export async function markJobAlertEmailSent(jobId: number): Promise<void> {
  await pool.execute(
    `UPDATE backup_jobs SET alert_email_sent_at = UTC_TIMESTAMP() WHERE id = ?`,
    [jobId]
  );
}

export interface JobDetail {
  job: BackupJobRow;
  /** The successful (or partial) backup produced by this job, if any. */
  backup: BackupRow | null;
  /** Per-connector download ledger for the backup above. */
  connectorDownloads: (BackupConnectorDownloadRow & {
    collector_machine_name?: string;
    collector_uuid?: string;
  })[];
  /** @deprecated Legacy delivery attempts — kept for backwards compat. */
  deliveryAttempts: BackupDeliveryAttemptRow[];
}

/**
 * Single-trip fetch for the Jobs detail modal. Aggregates everything the
 * UI needs — the job itself with joined names, the resulting backup
 * (if any), and its collector-delivery attempts — so the client only
 * has to call one server action when the operator clicks a row.
 *
 * The dispatch / retry timeline is *not* fetched as separate rows; the
 * client synthesises it from this job's `dispatch_attempts` counter so
 * unrelated same-day jobs never leak into another job's modal.
 */
export async function getJobDetailById(id: number): Promise<JobDetail | null> {
  const [jobRows] = await pool.execute<BackupJobRow[]>(
    `SELECT bj.*, s.server_name, s.project_label,
            a.hostname AS agent_hostname,
            u.name AS triggered_by_user_name
     FROM backup_jobs bj
     LEFT JOIN servers s ON bj.server_id = s.id
     LEFT JOIN agents a ON bj.agent_id = a.id
     LEFT JOIN users u ON bj.triggered_by_user_id = u.id
     WHERE bj.id = ? LIMIT 1`,
    [id]
  );
  const job = jobRows[0];
  if (!job) return null;

  const [backupRows] = await pool.execute<BackupRow[]>(
    `SELECT b.*, c.machine_name AS collector_machine_name
     FROM backups b
     LEFT JOIN collectors c ON b.assigned_collector_id = c.id
     WHERE b.job_id = ?
     ORDER BY b.created_at DESC
     LIMIT 1`,
    [job.id]
  );
  const backup = backupRows[0] || null;

  let connectorDownloads: (BackupConnectorDownloadRow & {
    collector_machine_name?: string;
    collector_uuid?: string;
  })[] = [];
  let deliveryAttempts: BackupDeliveryAttemptRow[] = [];

  if (backup) {
    connectorDownloads = await getLedgerForBackup(backup.id);
    connectorDownloads = connectorDownloads.filter(
      (r) => r.state === "downloaded"
    );

    const [attemptRows] = await pool.execute<BackupDeliveryAttemptRow[]>(
      `SELECT bda.*, c.machine_name AS collector_machine_name
       FROM backup_delivery_attempts bda
       LEFT JOIN collectors c ON bda.collector_id = c.id
       WHERE bda.backup_id = ?
       ORDER BY bda.attempt_no ASC, bda.id ASC`,
      [backup.id]
    );
    deliveryAttempts = attemptRows;
  }

  return { job, backup, connectorDownloads, deliveryAttempts };
}

// ---------------------------------------------------------------------------
// Phase E — broadcast trigger + throttled upload queue helpers
// ---------------------------------------------------------------------------

/**
 * Record that the agent has finished dumping + compressing and has the
 * zip waiting on local disk. Transitions the job to `local_ready` and
 * captures the manifest values Monitool will use later to verify the
 * upload (`local_size_bytes`, `local_sha256`).
 *
 * Idempotent — calling twice with the same `(jobUuid, agentDbId)` is a
 * no-op that refreshes the timestamp. The status only progresses if the
 * job is in a state that can reach `local_ready`; if a sibling
 * Monitool instance has already issued an upload permit (status moved
 * to `uploading`) the UPDATE is a no-op and `updated` returns false.
 */
export async function markJobLocalReady(
  jobUuid: string,
  agentDbId: number,
  data: {
    sizeBytes: number;
    sha256: string;
    dbCount?: number | null;
    partial?: boolean;
    partialReason?: string | null;
  }
): Promise<{ updated: boolean; id: number | null }> {
  const [result] = await pool.execute<ResultSetHeader>(
    `UPDATE backup_jobs
       SET status = 'local_ready',
           local_ready_at = COALESCE(local_ready_at, UTC_TIMESTAMP()),
           local_size_bytes = ?,
           local_sha256 = ?,
           local_db_count = ?,
           local_partial = ?,
           local_partial_reason = ?,
           progress_state = 'local_ready',
           progress_updated_at = UTC_TIMESTAMP(),
           started_at = COALESCE(started_at, UTC_TIMESTAMP())
     WHERE job_id = ?
       AND agent_id = ?
       AND status IN ('claimed','running','local_ready')`,
    [
      data.sizeBytes,
      data.sha256,
      data.dbCount ?? null,
      data.partial ? 1 : 0,
      data.partialReason ?? null,
      jobUuid,
      agentDbId,
    ]
  );
  if (result.affectedRows !== 1) return { updated: false, id: null };

  // Same id-lookup trick as `updateJobProgress` — saves the API route
  // a second UUID→id round-trip just to publish a bus event.
  const [idRows] = await pool.execute<(RowDataPacket & { id: number })[]>(
    "SELECT id FROM backup_jobs WHERE job_id = ? AND agent_id = ? LIMIT 1",
    [jobUuid, agentDbId]
  );
  return { updated: true, id: idRows[0]?.id ?? null };
}

/**
 * Returns the current number of jobs whose upload is actively running.
 * Used by `dispatchUploadPermits` to compute available slots before
 * issuing new permits. Counts both `uploading` (chunks in flight) and
 * jobs we've permitted but haven't seen progress on yet — protects
 * against double-permitting in the gap between SQL update and the
 * agent's first chunk POST.
 */
export async function countActiveUploads(): Promise<number> {
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT COUNT(*) AS cnt
       FROM backup_jobs
      WHERE status = 'uploading'
         OR (status = 'local_ready' AND upload_permit_sent_at IS NOT NULL)`
  );
  return Number(rows[0]?.cnt) || 0;
}

/**
 * Position of a `local_ready` job in the FIFO upload queue (1-based).
 * Returns 0 if the job isn't waiting (already permitted / uploading /
 * not found). Used by `/api/agent/backup-ready` to tell the agent
 * roughly when its turn will come up.
 */
export async function getLocalReadyQueuePosition(jobUuid: string): Promise<number> {
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT 1 + (
       SELECT COUNT(*) FROM backup_jobs older
        WHERE older.status = 'local_ready'
          AND older.upload_permit_sent_at IS NULL
          AND older.local_ready_at < target.local_ready_at
     ) AS position
       FROM backup_jobs target
      WHERE target.job_id = ?
        AND target.status = 'local_ready'
        AND target.upload_permit_sent_at IS NULL`,
    [jobUuid]
  );
  return Number(rows[0]?.position) || 0;
}

export interface UploadPermitCandidate extends RowDataPacket {
  id: number;
  job_id: string;
  agent_id: number | null;
  server_id: number;
  server_name: string | null;
  upload_attempts: number;
  local_ready_at: Date;
  agent_endpoint_url: string | null;
  agent_cert_fingerprint: string | null;
  agent_monitool_secret_encrypted: string | null;
}

/**
 * FIFO pick of `local_ready` jobs that still need an upload permit.
 * Joined with the agent's connection details so the dispatcher can
 * invoke the agent directly. `limit` is the number of free slots
 * computed from `backup_upload_max_concurrent` − `countActiveUploads()`.
 */
export async function getJobsReadyForUploadPermit(
  limit: number
): Promise<UploadPermitCandidate[]> {
  const safeLimit = Math.min(Math.max(1, Math.floor(Number(limit) || 1)), 100);
  const [rows] = await pool.execute<UploadPermitCandidate[]>(
    `SELECT bj.id, bj.job_id, bj.agent_id, bj.server_id,
            bj.upload_attempts, bj.local_ready_at,
            s.server_name,
            a.endpoint_url AS agent_endpoint_url,
            a.cert_fingerprint AS agent_cert_fingerprint,
            a.monitool_secret_encrypted AS agent_monitool_secret_encrypted
       FROM backup_jobs bj
       INNER JOIN servers s ON bj.server_id = s.id
       INNER JOIN agents a ON s.agent_id = a.id
      WHERE bj.status = 'local_ready'
        AND bj.upload_permit_sent_at IS NULL
        AND a.is_active = 1
        AND a.deleted_at IS NULL
        AND s.deleted_at IS NULL
        AND a.endpoint_url IS NOT NULL
        AND a.monitool_secret_encrypted IS NOT NULL
      ORDER BY bj.local_ready_at ASC
      LIMIT ${safeLimit}`
  );
  return rows;
}

/**
 * Atomic, concurrency-safe claim used by the upload-permit dispatcher.
 * Only one tick (across however many Monitool replicas) can ever flip
 * `upload_permit_sent_at` from NULL → NOW on a given row, so the agent
 * is guaranteed at most one `POST /api/v1/upload-now` per try.
 *
 * Returns true if this caller won the claim and should proceed to
 * actually invoke the agent. Returns false if a sibling already
 * permitted the job (we should skip).
 */
export async function tryClaimUploadPermit(jobId: number): Promise<boolean> {
  const [result] = await pool.execute<ResultSetHeader>(
    `UPDATE backup_jobs
        SET upload_permit_sent_at = UTC_TIMESTAMP(),
            upload_attempts = upload_attempts + 1
      WHERE id = ?
        AND status = 'local_ready'
        AND upload_permit_sent_at IS NULL`,
    [jobId]
  );
  return result.affectedRows === 1;
}

/**
 * Roll back a failed upload-permit RPC so the dispatcher will try
 * again on the next tick. We clear `upload_permit_sent_at` (the claim
 * flag) and stamp the error on `error_message` so the dashboard can
 * surface why a job is bouncing around in the queue.
 *
 * Distinct from `recordDispatchFailure` because the lifecycle is
 * different: dispatch failures count against a per-job 3-attempt cap
 * that ends in `status='failed'`; upload-permit failures don't yet
 * (the agent might just be momentarily unreachable but still holding
 * the local zip). Stale `local_ready` rows are reaped by the cleanup
 * cron, not by this counter.
 */
export async function recordUploadPermitFailure(
  jobId: number,
  errorMessage: string
): Promise<void> {
  await pool.execute(
    `UPDATE backup_jobs
        SET upload_permit_sent_at = NULL,
            error_message = ?
      WHERE id = ?
        AND status = 'local_ready'`,
    [errorMessage, jobId]
  );
}

/**
 * Reap `local_ready` jobs whose owning agent hasn't been seen for the
 * configured grace window. The agent presumably crashed / lost its
 * local zip; we mark the job as `failed` so the operator gets an alert
 * and the queue moves on. Returns the IDs of jobs that were reaped so
 * the caller can fire failure emails outside of the SQL transaction.
 */
export async function reapStaleLocalReadyJobs(
  agentSilenceMinutes: number
): Promise<{ id: number; job_id: string; server_id: number; server_name: string | null; error_message: string }[]> {
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT bj.id, bj.job_id, bj.server_id, s.server_name
       FROM backup_jobs bj
       INNER JOIN servers s ON bj.server_id = s.id
       LEFT JOIN agents a ON bj.agent_id = a.id
      WHERE bj.status = 'local_ready'
        AND (
          a.last_seen_at IS NULL
          OR a.last_seen_at <= DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? MINUTE)
        )`,
    [agentSilenceMinutes]
  );
  if (rows.length === 0) return [];

  const reaped: { id: number; job_id: string; server_id: number; server_name: string | null; error_message: string }[] = [];
  for (const row of rows) {
    const errorMessage = `Agent went silent (>${agentSilenceMinutes} min) before upload could start. Local zip presumed lost.`;
    const [updateResult] = await pool.execute<ResultSetHeader>(
      `UPDATE backup_jobs
          SET status = 'failed',
              error_message = ?,
              completed_at = UTC_TIMESTAMP()
        WHERE id = ?
          AND status = 'local_ready'`,
      [errorMessage, row.id as number]
    );
    if (updateResult.affectedRows === 1) {
      reaped.push({
        id: row.id as number,
        job_id: row.job_id as string,
        server_id: row.server_id as number,
        server_name: (row.server_name as string | null) ?? null,
        error_message: errorMessage,
      });
    }
  }
  return reaped;
}

// ---------------------------------------------------------------------------
// Phase F — stuck-job reconciliation helpers
// ---------------------------------------------------------------------------
//
// Used by `reconcileInflightJobs` (cron) to rescue rows that are stuck
// in `claimed` because the agent finished its local work but every
// `/api/agent/*` callback to Monitool failed (deploy mid-flight, route
// rename, transient outage). The reconciler pulls
// `GET /api/v1/jobs/:jobId/status` from the agent and applies whatever
// transition the agent's answer warrants — so these helpers exist
// purely to (a) find the candidate rows and (b) refresh
// `progress_updated_at` for jobs the agent says are still running, so
// we don't re-poll the same row every 5 min while it's legitimately
// in progress.
//
// Why no schema migration:
//   - `last_dispatch_at` is already stamped by `tryClaimJobForDispatch`
//   - `progress_updated_at` is already stamped by `updateJobProgress`
//     and `markJobLocalReady`
//   - Both columns already exist with appropriate NULL semantics.
// See `docs/db-backup/agent-api.md` §D and the Phase F dispatch /
// retry behaviour subsection for the full contract.

export interface ReconcileCandidate extends RowDataPacket {
  id: number;
  job_id: string;
  agent_id: number | null;
  server_id: number;
  server_name: string | null;
  last_dispatch_at: Date | null;
  progress_updated_at: Date | null;
  agent_endpoint_url: string | null;
  agent_cert_fingerprint: string | null;
  agent_monitool_secret_encrypted: string | null;
}

/**
 * Find rows that need a Phase F reconcile pull. Filters in priority
 * order:
 *
 *   1. `status = 'claimed'` — the only state the reconciler owns.
 *      `local_ready` / `uploading` / `completed` / `failed` have
 *      dedicated owners (`dispatchUploadPermits`, the chunk pipeline,
 *      `cleanupStaleUploads`).
 *   2. `created_at >= now - 24 h` — never poll stale historical rows;
 *      anything older has already been resolved one way or another.
 *   3. `last_dispatch_at <= now - 5 min` — give the agent a real
 *      chance to dump + compress + call back before declaring the
 *      row stuck. Smaller windows would generate spurious polls
 *      against agents that are just genuinely working.
 *   4. `progress_updated_at` empty OR ≥ 5 min stale — if the agent
 *      IS reaching us with progress reports, it can reach
 *      `/api/agent/backup-ready` too; skip those rows.
 *   5. Agent fully registered + active — same guards as the existing
 *      dispatchers so we never call into a half-registered or
 *      soft-deleted agent row.
 *
 * The 200-row LIMIT matches `getJobsReadyToDispatch` and is plenty
 * for any realistic fleet — at the 5-minute cadence it would take a
 * 1000-server outage to overflow, and even then the next tick mops
 * up.
 */
export async function getJobsNeedingReconcile(): Promise<ReconcileCandidate[]> {
  const [rows] = await pool.execute<ReconcileCandidate[]>(
    `SELECT bj.id, bj.job_id, bj.agent_id, bj.server_id,
            bj.last_dispatch_at, bj.progress_updated_at,
            s.server_name,
            a.endpoint_url             AS agent_endpoint_url,
            a.cert_fingerprint         AS agent_cert_fingerprint,
            a.monitool_secret_encrypted AS agent_monitool_secret_encrypted
       FROM backup_jobs bj
       INNER JOIN servers s ON bj.server_id = s.id
       INNER JOIN agents  a ON s.agent_id   = a.id
      WHERE bj.status = 'claimed'
        AND bj.agent_id = a.id
        AND bj.created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 24 HOUR)
        AND bj.last_dispatch_at IS NOT NULL
        AND bj.last_dispatch_at <= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 5 MINUTE)
        AND (bj.progress_updated_at IS NULL
             OR bj.progress_updated_at <= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 5 MINUTE))
        AND a.is_active = 1
        AND a.deleted_at IS NULL
        AND s.deleted_at IS NULL
        AND a.endpoint_url IS NOT NULL
        AND a.cert_fingerprint IS NOT NULL
        AND a.monitool_secret_encrypted IS NOT NULL
      ORDER BY bj.last_dispatch_at ASC
      LIMIT 200`
  );
  return rows;
}

/**
 * Refresh `progress_updated_at` to NOW for a single row without
 * touching `progress_state` / `progress_percent` / `progress_message`.
 * The reconciler calls this whenever the agent reports a non-terminal
 * state (`running` / `uploading` / `done`) so we don't re-poll the
 * same row on the next 5-minute tick while it's still legitimately
 * working.
 *
 * Why not piggyback on `updateJobProgress`: that helper also bumps
 * `progress_state` and conditionally promotes `claimed → running`.
 * The reconciler is observing, not authoring, so we keep the row's
 * progress fields exactly as the agent's own progress reports left
 * them and only nudge the freshness stamp.
 */
export async function touchJobProgress(jobDbId: number): Promise<void> {
  await pool.execute(
    `UPDATE backup_jobs SET progress_updated_at = UTC_TIMESTAMP() WHERE id = ?`,
    [jobDbId]
  );
}
