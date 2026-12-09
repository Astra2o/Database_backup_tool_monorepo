import { pool } from "@/lib/db";
import { BackupRow } from "@/lib/types";
import { ResultSetHeader, RowDataPacket } from "mysql2";

export interface BackupFilters {
  status?: string;
  serverId?: number;
}

export async function getBackups(filters?: BackupFilters) {
  let query = `
    SELECT b.*, s.server_name, s.project_label, c.machine_name as collector_machine_name
    FROM backups b
    LEFT JOIN servers s ON b.server_id = s.id
    LEFT JOIN collectors c ON b.assigned_collector_id = c.id
    WHERE 1=1
  `;
  const params: (string | number)[] = [];

  if (filters?.status) {
    query += " AND b.status = ?";
    params.push(filters.status);
  }
  if (filters?.serverId) {
    query += " AND b.server_id = ?";
    params.push(filters.serverId);
  }

  query += " ORDER BY b.created_at DESC LIMIT 500";

  const [rows] = await pool.execute<BackupRow[]>(query, params);
  return rows;
}

export async function getBackupById(id: number) {
  const [rows] = await pool.execute<BackupRow[]>(
    `SELECT b.*, s.server_name, s.project_label, c.machine_name as collector_machine_name
     FROM backups b
     LEFT JOIN servers s ON b.server_id = s.id
     LEFT JOIN collectors c ON b.assigned_collector_id = c.id
     WHERE b.id = ? LIMIT 1`,
    [id]
  );
  return rows[0] || null;
}

export async function getBackupByBackupId(backupId: string) {
  const [rows] = await pool.execute<BackupRow[]>(
    "SELECT * FROM backups WHERE backup_id = ? LIMIT 1",
    [backupId]
  );
  return rows[0] || null;
}

export async function createBackup(data: {
  backup_id: string;
  job_id: number;
  server_id: number;
  file_name: string;
  file_size: number;
  sha256: string;
  manifest: string;
  status?: string;
  partial_reason?: string | null;
}) {
  const [result] = await pool.execute<ResultSetHeader>(
    `INSERT INTO backups (backup_id, job_id, server_id, file_name, file_size, sha256, manifest, status, partial_reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      data.backup_id,
      data.job_id,
      data.server_id,
      data.file_name,
      data.file_size,
      data.sha256,
      data.manifest,
      data.status || "available",
      data.partial_reason || null,
    ]
  );
  return result.insertId;
}

export async function updateBackupStatus(
  id: number,
  status: string,
  extra?: Partial<{
    assigned_collector_id: number | null;
    claimed_at: boolean;
    downloaded_at: boolean;
    temp_deleted_at: boolean;
    alert_email_sent: boolean;
    partial_reason: string | null;
  }>
) {
  const fields = ["status = ?"];
  const values: (string | number | boolean | null)[] = [status];

  if (extra?.assigned_collector_id !== undefined) {
    fields.push("assigned_collector_id = ?");
    values.push(extra.assigned_collector_id);
  }
  if (extra?.claimed_at) {
    fields.push("claimed_at = UTC_TIMESTAMP()");
  }
  if (extra?.downloaded_at) {
    fields.push("downloaded_at = UTC_TIMESTAMP()");
  }
  if (extra?.temp_deleted_at) {
    fields.push("temp_deleted_at = UTC_TIMESTAMP()");
  }
  if (extra?.alert_email_sent !== undefined) {
    fields.push("alert_email_sent = ?");
    values.push(extra.alert_email_sent);
  }
  if (extra?.partial_reason !== undefined) {
    fields.push("partial_reason = ?");
    values.push(extra.partial_reason);
  }

  values.push(id);
  await pool.execute(
    `UPDATE backups SET ${fields.join(", ")} WHERE id = ?`,
    values
  );
}

export async function getAvailableBackups() {
  const [rows] = await pool.execute<BackupRow[]>(
    `SELECT b.*, s.server_name, s.project_label
     FROM backups b
     LEFT JOIN servers s ON b.server_id = s.id
     WHERE b.status = 'available'
     ORDER BY b.created_at ASC`
  );
  return rows;
}

export async function getTimedOutAssignedBackups(timeoutMinutes: number) {
  const [rows] = await pool.execute<BackupRow[]>(
    `SELECT b.*, s.server_name, s.project_label
     FROM backups b
     LEFT JOIN servers s ON b.server_id = s.id
     WHERE b.status = 'assigned'
       AND b.claimed_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? MINUTE)
     ORDER BY b.claimed_at ASC`,
    [timeoutMinutes]
  );
  return rows;
}

export async function getTodayBackupStats() {
  const { getLocalDayWindow } = await import("@/lib/local-day");
  const { startUtc, endUtc } = getLocalDayWindow();
  return getBackupStatsForDay(startUtc, endUtc);
}

export async function getBackupStatsForDay(startUtc: string, endUtc: string) {
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT
      COUNT(*) as total,
      SUM(CASE WHEN status = 'available' THEN 1 ELSE 0 END) as awaiting_pickup,
      SUM(CASE WHEN status IN ('assigned','downloading') THEN 1 ELSE 0 END) as downloading,
      SUM(CASE WHEN status = 'downloaded' THEN 1 ELSE 0 END) as downloaded,
      SUM(CASE WHEN status = 'partial' THEN 1 ELSE 0 END) as partial,
      SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failed,
      COALESCE(SUM(file_size), 0) as total_size
    FROM backups
    WHERE created_at >= ? AND created_at < ?`,
    [startUtc, endUtc]
  );
  return rows[0];
}

export async function deleteBackup(id: number) {
  await pool.execute("DELETE FROM backups WHERE id = ?", [id]);
}

export interface BackupWithConnectorDownloads extends BackupRow {
  connectorDownloads: {
    collector_id: number;
    collector_machine_name: string;
    downloaded_at: Date | null;
  }[];
}

/** Backups list with per-connector download ledger attached. */
export async function getBackupsWithConnectorDownloads(
  filters?: BackupFilters
): Promise<BackupWithConnectorDownloads[]> {
  const backups = await getBackups(filters);
  if (backups.length === 0) return [];

  const ids = backups.map((b) => b.id);
  const placeholders = ids.map(() => "?").join(",");
  const [ledgerRows] = await pool.execute<
    (RowDataPacket & {
      backup_id: number;
      collector_id: number;
      collector_machine_name: string;
      downloaded_at: Date | null;
    })[]
  >(
    `SELECT bcd.backup_id, bcd.collector_id, c.machine_name AS collector_machine_name,
            bcd.downloaded_at
     FROM backup_connector_downloads bcd
     INNER JOIN collectors c ON c.id = bcd.collector_id
     WHERE bcd.backup_id IN (${placeholders})
       AND bcd.state = 'downloaded'
     ORDER BY bcd.downloaded_at DESC`,
    ids
  );

  const ledgerMap = new Map<
    number,
    BackupWithConnectorDownloads["connectorDownloads"]
  >();
  for (const row of ledgerRows) {
    const list = ledgerMap.get(row.backup_id) ?? [];
    list.push({
      collector_id: row.collector_id,
      collector_machine_name: row.collector_machine_name,
      downloaded_at: row.downloaded_at,
    });
    ledgerMap.set(row.backup_id, list);
  }

  return backups.map((b) => ({
    ...b,
    connectorDownloads: ledgerMap.get(b.id) ?? [],
  }));
}

/**
 * Returns the most recent backups for a single server, joined with the
 * collector's machine name. Used by the per-agent detail page so the
 * admin can eyeball partial / failed entries (and their reasons)
 * without leaving the agent screen.
 */
export async function getRecentBackupsForServer(
  serverId: number,
  limit = 15
) {
  // mysql2 prepared statements reject `LIMIT ?` on some MySQL builds
  // ("Incorrect arguments to mysqld_stmt_execute") because the driver
  // sends it as a string. `limit` is internal, never user input, so
  // we coerce + clamp it and inline the integer.
  const safeLimit = Math.min(Math.max(1, Math.floor(Number(limit) || 15)), 100);
  const [rows] = await pool.execute<BackupRow[]>(
    `SELECT b.*, c.machine_name as collector_machine_name
     FROM backups b
     LEFT JOIN collectors c ON b.assigned_collector_id = c.id
     WHERE b.server_id = ?
     ORDER BY b.created_at DESC
     LIMIT ${safeLimit}`,
    [serverId]
  );
  return rows;
}

export async function getLastBackupPerServer() {
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT s.id as server_id, s.server_name, b.created_at as last_backup_at, b.status as last_status, b.file_size as last_size_bytes
     FROM servers s
     LEFT JOIN backups b ON b.server_id = s.id
       AND b.id = (SELECT b2.id FROM backups b2 WHERE b2.server_id = s.id ORDER BY b2.created_at DESC LIMIT 1)
     WHERE s.is_active = 1
     ORDER BY s.server_name ASC`
  );
  return rows;
}

// ─── Connector Phase 1 ──────────────────────────────────────────────
//
// The functions below drive the new fan-out delivery model:
//
//   • `getDistributableBackups`        — dispatcher input
//   • `getPendingBackupsForCollector`  — `/api/collector/pending-backups`
//   • `getPendingSummaryForCollector`  — `/api/collector/poll`
//   • `recomputeDownloadCount`         — `/api/backups/confirm`
//   • `refreshBackupDistributionStatus` — confirm + cleanup cron
//   • `getServerTableForCollector`     — `/api/collector/servers`
//   • `getDistributingBackupsOlderThan` — alert + cleanup crons
//
// Each helper is documented inline with the design reference. See
// `docs/db-backup/connectors/phase-1.md` §2 for the SQL rationale.

/**
 * Backups the dispatcher should currently be fanning out to online
 * connectors. Includes both:
 *
 * - `available` rows that have never been offered to anyone yet, AND
 * - `distributing` rows that have ≥1 confirmed copy but still need more.
 *
 * `expired` / `failed` / `fully_distributed` / `partial` are excluded
 * (terminal or out-of-scope for distribution).
 */
export async function getDistributableBackups(maxAgeHours: number) {
  const [rows] = await pool.execute<BackupRow[]>(
    `SELECT b.*, s.server_name, s.project_label
       FROM backups b
       LEFT JOIN servers s ON b.server_id = s.id
      WHERE b.status IN ('available','distributing')
        AND b.download_count < b.required_download_count
        AND b.created_at > DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? HOUR)
      ORDER BY b.created_at ASC`,
    [maxAgeHours]
  );
  return rows;
}

/**
 * Rows the dispatcher should mark as `expired` / `failed`: backups
 * older than the TTL that never reached `required_download_count`.
 * `cleanup-fully-distributed.ts` consumes this list.
 */
export async function getExpiredUndistributedBackups(maxAgeHours: number) {
  const [rows] = await pool.execute<BackupRow[]>(
    `SELECT b.*, s.server_name, s.project_label
       FROM backups b
       LEFT JOIN servers s ON b.server_id = s.id
      WHERE b.status IN ('available','distributing')
        AND b.download_count < b.required_download_count
        AND b.created_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? HOUR)
      ORDER BY b.created_at ASC`,
    [maxAgeHours]
  );
  return rows;
}

/**
 * Backups stuck in `distributing` longer than `hours` with the alert
 * email still un-sent. `alert-under-distributed.ts` consumes this list.
 */
export async function getDistributingBackupsOlderThan(hours: number) {
  const [rows] = await pool.execute<BackupRow[]>(
    `SELECT b.*, s.server_name, s.project_label
       FROM backups b
       LEFT JOIN servers s ON b.server_id = s.id
      WHERE b.status = 'distributing'
        AND b.alert_email_sent = 0
        AND b.created_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? HOUR)
      ORDER BY b.created_at ASC`,
    [hours]
  );
  return rows;
}

/**
 * Backups flipped to `fully_distributed` but whose temp file is still
 * on disk. `cleanup-fully-distributed.ts` deletes the file then sets
 * `temp_deleted_at`.
 */
export async function getFullyDistributedBackupsWithFile() {
  const [rows] = await pool.execute<BackupRow[]>(
    `SELECT * FROM backups
      WHERE status = 'fully_distributed'
        AND temp_deleted_at IS NULL
      ORDER BY updated_at ASC`
  );
  return rows;
}

/**
 * System-wide count of backups in `distributing` state — surfaced to
 * each connector via `/poll` as `summary.underDistributedSystemWide`
 * so the GUI badge can say "3 backups awaiting your office".
 */
export async function countSystemWideUnderDistributed(): Promise<number> {
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT COUNT(*) AS cnt FROM backups WHERE status = 'distributing'`
  );
  return Number(rows[0]?.cnt || 0);
}

/**
 * Backups still owed to one specific connector. Powers both
 * `/api/collector/poll` (count + change-hash) and
 * `/api/collector/pending-backups` (full list).
 *
 * Returns rows where:
 *
 *  - backup is still in a distributable state (`available`/`distributing`),
 *  - backup hasn't met `required_download_count` system-wide,
 *  - the ledger row for this connector is NULL (never offered) OR
 *    `notified`/`failed` (offered but still owed),
 *  - the backup is within the TTL.
 */
export async function getPendingBackupsForCollector(params: {
  collectorId: number;
  maxAgeHours: number;
  limit?: number;
}) {
  const limit = Math.min(Math.max(1, Math.floor(params.limit ?? 100)), 500);
  // `LIMIT ?` is inlined (after clamp) because mysql2 prepared
  // statements reject parameterised LIMIT on some MySQL builds — same
  // workaround as `getRecentBackupsForServer` above.
  const [rows] = await pool.execute<
    (BackupRow & {
      ledger_state: string | null;
      attempts: number | null;
      priority_label: "high" | "normal" | "low";
    })[]
  >(
    `SELECT b.*,
            s.server_name,
            s.project_label,
            bcd.state    AS ledger_state,
            bcd.attempts AS attempts,
            'normal'     AS priority_label
       FROM backups b
       JOIN servers s ON b.server_id = s.id
  LEFT JOIN backup_connector_downloads bcd
         ON bcd.backup_id = b.id AND bcd.collector_id = ?
      WHERE b.status IN ('available','distributing')
        AND b.download_count < b.required_download_count
        AND (bcd.state IS NULL OR bcd.state IN ('notified','failed'))
        AND b.created_at > DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? HOUR)
      ORDER BY b.created_at ASC
      LIMIT ${limit}`,
    [params.collectorId, params.maxAgeHours]
  );
  return rows;
}

/**
 * Cheap summary for `/api/collector/poll` — total pending count, a
 * stable hash of the sorted backup-id list, and the most recent
 * change timestamp. Connector compares the hash + change-at against
 * its local cache to decide whether to fetch the full list.
 */
export async function getPendingSummaryForCollector(params: {
  collectorId: number;
  maxAgeHours: number;
}) {
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT COUNT(*)                                                  AS pending_count,
            SHA1(GROUP_CONCAT(b.backup_id ORDER BY b.backup_id SEPARATOR ',')) AS pending_hash,
            MAX(
              GREATEST(b.updated_at, COALESCE(bcd.updated_at, '1970-01-01'))
            )                                                          AS last_change_at
       FROM backups b
  LEFT JOIN backup_connector_downloads bcd
         ON bcd.backup_id = b.id AND bcd.collector_id = ?
      WHERE b.status IN ('available','distributing')
        AND b.download_count < b.required_download_count
        AND (bcd.state IS NULL OR bcd.state IN ('notified','failed'))
        AND b.created_at > DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? HOUR)`,
    [params.collectorId, params.maxAgeHours]
  );
  return {
    pendingCount: Number(rows[0]?.pending_count || 0),
    pendingHash: (rows[0]?.pending_hash as string | null) ?? "",
    lastChangeAt: (rows[0]?.last_change_at as Date | null) ?? null,
  };
}

/**
 * Recompute `download_count` from the ledger and re-evaluate the
 * `distributing → fully_distributed` threshold. Called inside the
 * `/api/backups/confirm` transaction.
 *
 * Returns the updated row state so the endpoint can pass
 * `{ downloadCount, fullyDistributed }` straight to the client.
 */
export async function refreshBackupDistributionStatus(
  backupId: number
): Promise<{
  downloadCount: number;
  requiredDownloadCount: number;
  fullyDistributed: boolean;
  status: BackupRow["status"];
}> {
  // Recompute the count from the ledger — single source of truth so a
  // network blink + retry never double-counts.
  await pool.execute(
    `UPDATE backups b
        SET download_count = (
          SELECT COUNT(*) FROM backup_connector_downloads
           WHERE backup_id = b.id AND state = 'downloaded'
        )
      WHERE b.id = ?`,
    [backupId]
  );

  // Re-evaluate status against the threshold. Don't touch terminal
  // states (`expired`, `failed`, `partial`) — those got there for a
  // reason and a stray late confirm shouldn't resurrect them.
  await pool.execute(
    `UPDATE backups
        SET status = CASE
                       WHEN download_count >= required_download_count THEN 'fully_distributed'
                       WHEN download_count > 0                        THEN 'distributing'
                       ELSE status
                     END,
            downloaded_at = COALESCE(downloaded_at,
                                     CASE WHEN download_count >= required_download_count
                                          THEN UTC_TIMESTAMP() ELSE NULL END)
      WHERE id = ?
        AND status NOT IN ('expired','failed','partial')`,
    [backupId]
  );

  const [rows] = await pool.execute<BackupRow[]>(
    `SELECT id, status, download_count, required_download_count
       FROM backups WHERE id = ? LIMIT 1`,
    [backupId]
  );
  const r = rows[0];
  return {
    downloadCount: Number(r?.download_count || 0),
    requiredDownloadCount: Number(r?.required_download_count || 2),
    fullyDistributed: r?.status === "fully_distributed",
    status: (r?.status as BackupRow["status"]) || "available",
  };
}

/**
 * Mark a backup `expired` (had ≥1 confirmed copy but TTL passed) or
 * `failed` (zero copies, total delivery failure). Used by the cleanup
 * cron. Also clears the alert flag so a re-armed retry path can
 * trigger a fresh email.
 */
export async function markBackupExpiredOrFailed(
  backupId: number,
  finalStatus: "expired" | "failed"
): Promise<void> {
  await pool.execute(
    `UPDATE backups
        SET status = ?,
            temp_deleted_at = COALESCE(temp_deleted_at, UTC_TIMESTAMP())
      WHERE id = ?`,
    [finalStatus, backupId]
  );
}

/**
 * Mark `temp_deleted_at` after a successful temp-file unlink. Called
 * by `cleanup-fully-distributed.ts` once the file is gone.
 */
export async function markTempDeleted(backupId: number): Promise<void> {
  await pool.execute(
    `UPDATE backups SET temp_deleted_at = UTC_TIMESTAMP() WHERE id = ?`,
    [backupId]
  );
}

/**
 * Drives `/api/collector/servers` — one row per active server with
 * the connector's own download history layered on top. Heavy join
 * but called rarely (once per day per connector by design).
 */
export async function getServerTableForCollector(collectorId: number) {
  const [rows] = await pool.execute<
    (RowDataPacket & {
      server_id: number;
      server_name: string;
      project_label: string | null;
      is_active: 0 | 1;
      retention_days: number | null;
      engine_summary: string | null;
      last_backup_id: string | null;
      last_backup_created_at: Date | null;
      last_backup_size: number | null;
      last_backup_status: BackupRow["status"] | null;
      last_backup_sha256: string | null;
      this_connector_last_state: string | null;
      this_connector_last_dl_at: Date | null;
      lifetime_count: number | null;
      lifetime_bytes: number | null;
      backups_30d: number;
      succeeded_30d: number;
      avg_size_30d: number | null;
    })[]
  >(
    `SELECT
        s.id                                                  AS server_id,
        s.server_name,
        s.project_label,
        s.is_active,
        s.retention_days,
        (
          SELECT GROUP_CONCAT(DISTINCT se.engine ORDER BY se.engine)
            FROM server_engines se
           WHERE se.server_id = s.id AND se.is_active = 1
        )                                                     AS engine_summary,

        lb.backup_id                                          AS last_backup_id,
        lb.created_at                                         AS last_backup_created_at,
        lb.file_size                                          AS last_backup_size,
        lb.status                                             AS last_backup_status,
        lb.sha256                                             AS last_backup_sha256,

        bcd.state                                             AS this_connector_last_state,
        bcd.downloaded_at                                     AS this_connector_last_dl_at,

        (SELECT COUNT(*) FROM backup_connector_downloads bcd2
            JOIN backups b2 ON bcd2.backup_id = b2.id
           WHERE b2.server_id = s.id AND bcd2.collector_id = ?
             AND bcd2.state = 'downloaded'
        )                                                     AS lifetime_count,
        (SELECT COALESCE(SUM(b2.file_size), 0) FROM backup_connector_downloads bcd2
            JOIN backups b2 ON bcd2.backup_id = b2.id
           WHERE b2.server_id = s.id AND bcd2.collector_id = ?
             AND bcd2.state = 'downloaded'
        )                                                     AS lifetime_bytes,

        (SELECT COUNT(*) FROM backups b3
           WHERE b3.server_id = s.id
             AND b3.created_at > DATE_SUB(UTC_TIMESTAMP(), INTERVAL 30 DAY)
        )                                                     AS backups_30d,
        (SELECT COUNT(*) FROM backups b3
           WHERE b3.server_id = s.id
             AND b3.created_at > DATE_SUB(UTC_TIMESTAMP(), INTERVAL 30 DAY)
             AND b3.status IN ('downloaded','distributing','fully_distributed')
        )                                                     AS succeeded_30d,
        (SELECT AVG(b3.file_size) FROM backups b3
           WHERE b3.server_id = s.id
             AND b3.created_at > DATE_SUB(UTC_TIMESTAMP(), INTERVAL 30 DAY)
             AND b3.status IN ('downloaded','distributing','fully_distributed')
        )                                                     AS avg_size_30d
       FROM servers s
  LEFT JOIN backups lb
         ON lb.id = (
              SELECT id FROM backups
               WHERE server_id = s.id
               ORDER BY created_at DESC
               LIMIT 1
            )
  LEFT JOIN backup_connector_downloads bcd
         ON bcd.backup_id = lb.id AND bcd.collector_id = ?
      WHERE s.is_active = 1 AND s.deleted_at IS NULL
      ORDER BY s.server_name ASC`,
    [collectorId, collectorId, collectorId]
  );
  return rows;
}

/**
 * Mark `alert_email_sent = 1` after an under-distributed warning was
 * dispatched. Keeps the cron idempotent so a single backup never
 * triggers a flood of identical emails.
 */
export async function markAlertEmailSent(backupId: number): Promise<void> {
  await pool.execute(
    `UPDATE backups SET alert_email_sent = 1 WHERE id = ?`,
    [backupId]
  );
}
