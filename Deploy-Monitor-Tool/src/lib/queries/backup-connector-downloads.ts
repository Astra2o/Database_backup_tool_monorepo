/**
 * Connector Phase 1 — per-connector × per-backup delivery ledger.
 *
 * Replaces the old single-collector pointer on `backups`
 * (`assigned_collector_id` + `status='assigned'|'downloading'|'downloaded'`)
 * with a many-to-many ledger that drives the ≥N-of-M retention rule.
 *
 * The full design lives in `docs/db-backup/connectors/phase-1.md` §1.1
 * and §2. State machine per row:
 *
 *   notified ──► downloading ──► downloaded
 *                            └─► failed ─► (back to notified on retry)
 */

import { pool } from "@/lib/db";
import { BackupConnectorDownloadRow } from "@/lib/types";
import { ResultSetHeader, RowDataPacket } from "mysql2";

/**
 * UPSERT a `notified` ledger row. Called by:
 *
 * - the dispatcher when fanning out a new backup to every online connector,
 * - `/api/collector/pending-backups` for every row returned so subsequent
 *   polls / SSE events can see "this connector has been told about backup X".
 *
 * Idempotent: re-running on an existing row just bumps `notified_at`
 * (and only when the row hasn't already moved past `notified`/`failed`,
 * so we don't accidentally re-notify a row that's mid-download).
 */
export async function upsertNotified(
  backupId: number,
  collectorId: number
): Promise<void> {
  await pool.execute(
    `INSERT INTO backup_connector_downloads
       (backup_id, collector_id, state, notified_at)
     VALUES (?, ?, 'notified', UTC_TIMESTAMP())
     ON DUPLICATE KEY UPDATE
       notified_at = IF(state IN ('notified','failed'), UTC_TIMESTAMP(), notified_at)`,
    [backupId, collectorId]
  );
}

/**
 * UPSERT a `downloading` ledger row. Called by `/api/backups/download/{id}`
 * on request entry so the in-flight backup drops out of this connector's
 * `/pending-backups` response (prevents a duplicate-download storm when
 * SSE and polling both fire).
 */
export async function upsertDownloading(
  backupId: number,
  collectorId: number
): Promise<void> {
  await pool.execute(
    `INSERT INTO backup_connector_downloads
       (backup_id, collector_id, state, download_started_at, attempts)
     VALUES (?, ?, 'downloading', UTC_TIMESTAMP(), 1)
     ON DUPLICATE KEY UPDATE
       state = 'downloading',
       download_started_at = COALESCE(download_started_at, UTC_TIMESTAMP()),
       attempts = attempts + 1`,
    [backupId, collectorId]
  );
}

/**
 * UPSERT a `downloaded` ledger row. Called by `/api/backups/confirm`.
 * Idempotent — a retry after a network blink resolves to the same final
 * state, preserving the original `downloaded_at` timestamp.
 */
export async function upsertDownloaded(
  backupId: number,
  collectorId: number,
  bytesDownloaded: number | null,
  sha256Verified: 0 | 1 | null
): Promise<void> {
  await pool.execute(
    `INSERT INTO backup_connector_downloads
       (backup_id, collector_id, state, downloaded_at,
        bytes_downloaded, sha256_verified)
     VALUES (?, ?, 'downloaded', UTC_TIMESTAMP(), ?, ?)
     ON DUPLICATE KEY UPDATE
       state = 'downloaded',
       downloaded_at = COALESCE(downloaded_at, UTC_TIMESTAMP()),
       bytes_downloaded = VALUES(bytes_downloaded),
       sha256_verified = VALUES(sha256_verified),
       error_message = NULL`,
    [backupId, collectorId, bytesDownloaded, sha256Verified]
  );
}

/**
 * Mark a row as `failed` with an error message. Used by the confirm
 * endpoint on SHA mismatch and by the reconcile loop / cleanup crons.
 */
export async function markFailed(
  backupId: number,
  collectorId: number,
  errorMessage: string
): Promise<void> {
  await pool.execute(
    `INSERT INTO backup_connector_downloads
       (backup_id, collector_id, state, error_message, attempts)
     VALUES (?, ?, 'failed', ?, 1)
     ON DUPLICATE KEY UPDATE
       state = 'failed',
       error_message = VALUES(error_message),
       attempts = attempts + 1`,
    [backupId, collectorId, errorMessage]
  );
}

/**
 * All ledger rows for one collector still in a "owed" state
 * (`notified` or `failed`). Used by `/api/collector/pending-backups`
 * indirectly via the join in `getPendingBackupsForCollector`.
 */
export async function getOwedLedgerRowsForCollector(
  collectorId: number
): Promise<BackupConnectorDownloadRow[]> {
  const [rows] = await pool.execute<BackupConnectorDownloadRow[]>(
    `SELECT * FROM backup_connector_downloads
     WHERE collector_id = ? AND state IN ('notified','failed')
     ORDER BY notified_at ASC`,
    [collectorId]
  );
  return rows;
}

/**
 * Count rows currently `downloading` for one collector. Surfaced as
 * `summary.currentlyDownloading` in `/poll`. Should usually be 0 or 1
 * (the connector runs a sequential download loop).
 */
export async function countDownloadingForCollector(
  collectorId: number
): Promise<number> {
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT COUNT(*) AS cnt FROM backup_connector_downloads
     WHERE collector_id = ? AND state = 'downloading'`,
    [collectorId]
  );
  return Number(rows[0]?.cnt || 0);
}

/**
 * Count rows confirmed today (UTC) for one collector. Surfaced as
 * `summary.downloadedToday` in `/poll`.
 */
export async function countDownloadedTodayForCollector(
  collectorId: number
): Promise<number> {
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT COUNT(*) AS cnt FROM backup_connector_downloads
     WHERE collector_id = ?
       AND state = 'downloaded'
       AND DATE(downloaded_at) = DATE(UTC_TIMESTAMP())`,
    [collectorId]
  );
  return Number(rows[0]?.cnt || 0);
}

/**
 * Count failed-today rows for one collector. Surfaced as
 * `summary.failedToday` in `/poll`.
 */
export async function countFailedTodayForCollector(
  collectorId: number
): Promise<number> {
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT COUNT(*) AS cnt FROM backup_connector_downloads
     WHERE collector_id = ?
       AND state = 'failed'
       AND DATE(updated_at) = DATE(UTC_TIMESTAMP())`,
    [collectorId]
  );
  return Number(rows[0]?.cnt || 0);
}

/**
 * Check if a row already exists in the `downloaded` state — used by
 * `/api/backups/download/{id}` to return 409 when the connector tries
 * to re-download something it already confirmed.
 */
export async function getLedgerState(
  backupId: number,
  collectorId: number
): Promise<BackupConnectorDownloadRow["state"] | null> {
  const [rows] = await pool.execute<BackupConnectorDownloadRow[]>(
    `SELECT state FROM backup_connector_downloads
     WHERE backup_id = ? AND collector_id = ? LIMIT 1`,
    [backupId, collectorId]
  );
  return rows[0]?.state || null;
}

/**
 * Full per-connector ledger for one backup. Powers the admin
 * "who downloaded this backup?" panel on `/backup/backups/{id}` (Phase 2 UI).
 */
export async function getLedgerForBackup(backupId: number) {
  const [rows] = await pool.execute<
    (BackupConnectorDownloadRow & { collector_machine_name?: string })[]
  >(
    `SELECT bcd.*, c.machine_name AS collector_machine_name, c.collector_id AS collector_uuid
     FROM backup_connector_downloads bcd
     LEFT JOIN collectors c ON c.id = bcd.collector_id
     WHERE bcd.backup_id = ?
     ORDER BY bcd.updated_at DESC`,
    [backupId]
  );
  return rows;
}

/**
 * Batch fetch per-connector download ledger for many backups.
 * Returns a map keyed by backup_id (numeric).
 */
export async function getLedgerForBackups(backupIds: number[]) {
  if (backupIds.length === 0) return new Map<number, Awaited<ReturnType<typeof getLedgerForBackup>>>();

  const placeholders = backupIds.map(() => "?").join(",");
  const [rows] = await pool.execute<
    (BackupConnectorDownloadRow & {
      collector_machine_name?: string;
      collector_uuid?: string;
    })[]
  >(
    `SELECT bcd.*, c.machine_name AS collector_machine_name, c.collector_id AS collector_uuid
     FROM backup_connector_downloads bcd
     LEFT JOIN collectors c ON c.id = bcd.collector_id
     WHERE bcd.backup_id IN (${placeholders})
       AND bcd.state = 'downloaded'
     ORDER BY bcd.downloaded_at DESC`,
    backupIds
  );

  const map = new Map<number, typeof rows>();
  for (const row of rows) {
    const list = map.get(row.backup_id) ?? [];
    list.push(row);
    map.set(row.backup_id, list);
  }
  return map;
}

/**
 * Collectors that have NOT confirmed (state != 'downloaded') for the
 * given backup. The dispatcher uses this to decide who to fan out to.
 * Returns collector row IDs only (not UUIDs).
 */
export async function getCollectorIdsAlreadyDownloaded(
  backupId: number
): Promise<number[]> {
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT collector_id FROM backup_connector_downloads
     WHERE backup_id = ? AND state = 'downloaded'`,
    [backupId]
  );
  return rows.map((r) => Number(r.collector_id));
}

/**
 * Sweep for rows stuck in `downloading` longer than `staleMinutes`.
 * Used by the dispatcher's self-healing pass — a connector that
 * crashed mid-download leaves a row here; we reset it to `notified`
 * so the row reappears in the next `/pending-backups` response (or
 * gets a fresh SSE push on the next tick).
 */
export async function resetStaleDownloadingRows(
  staleMinutes: number
): Promise<number> {
  const [result] = await pool.execute<ResultSetHeader>(
    `UPDATE backup_connector_downloads
        SET state = 'notified', download_started_at = NULL
      WHERE state = 'downloading'
        AND download_started_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? MINUTE)`,
    [staleMinutes]
  );
  return result.affectedRows;
}

/**
 * Revert a single `downloading` row to `notified` — called from the
 * download route's `cleanup()` handler when the HTTP request aborts
 * before the stream emits `end`. Together with the dispatcher's
 * heartbeat / time-based sweeps this forms layer 1 of the 3-layer
 * "release lock when connector goes offline mid-download" defense:
 *
 *   Layer 1 (this fn)              — instant, fires on TCP abort
 *   Layer 2 (offline-collector)    — ~3.5 min, heartbeat stale
 *   Layer 3 (stale-downloading)    — 5 min, slow-but-alive backstop
 *
 * The `state = 'downloading'` guard makes this a no-op for rows that
 * already moved past `downloading` (e.g. a `/confirm` landing in the
 * same tick as the abort), so calling it on every abort is safe even
 * for completed downloads.
 */
export async function revertDownloadingToNotified(
  backupId: number,
  collectorId: number
): Promise<number> {
  const [result] = await pool.execute<ResultSetHeader>(
    `UPDATE backup_connector_downloads
        SET state = 'notified', download_started_at = NULL
      WHERE backup_id = ? AND collector_id = ?
        AND state = 'downloading'`,
    [backupId, collectorId]
  );
  return result.affectedRows;
}

/**
 * Sweep for `downloading` rows whose collector is now offline (heartbeat
 * stale, deactivated, or soft-deleted). This is layer 2 of the offline
 * release defense — covers the case where the TCP abort handler never
 * fires (half-open socket from a hard crash / power loss / kernel kill
 * on the connector side). Called from the backup dispatcher every tick
 * so recovery happens within ~heartbeat_threshold + tick_interval.
 *
 * `offlineThresholdSeconds` should match
 * `backup_collector_offline_threshold_seconds` so a collector is
 * considered offline here by the same rule the dispatcher uses to
 * decide who is eligible to receive new BACKUP_READY notifications.
 */
export async function resetDownloadingForOfflineCollectors(
  offlineThresholdSeconds: number
): Promise<number> {
  const [result] = await pool.execute<ResultSetHeader>(
    `UPDATE backup_connector_downloads bcd
       JOIN collectors c ON c.id = bcd.collector_id
        SET bcd.state = 'notified', bcd.download_started_at = NULL
      WHERE bcd.state = 'downloading'
        AND (
          c.is_active = 0
          OR c.deleted_at IS NOT NULL
          OR c.last_heartbeat_at IS NULL
          OR c.last_heartbeat_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? SECOND)
        )`,
    [offlineThresholdSeconds]
  );
  return result.affectedRows;
}

/**
 * Total downloaded byte volume by one connector (lifetime). Used by
 * `/api/collector/servers` for the GUI table's "total stored" column.
 */
export async function getLifetimeBytesForCollector(
  collectorId: number
): Promise<number> {
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT COALESCE(SUM(bytes_downloaded), 0) AS bytes
     FROM backup_connector_downloads
     WHERE collector_id = ? AND state = 'downloaded'`,
    [collectorId]
  );
  return Number(rows[0]?.bytes || 0);
}
