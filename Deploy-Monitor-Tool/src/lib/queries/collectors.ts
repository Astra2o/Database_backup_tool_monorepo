import { pool } from "@/lib/db";
import { CollectorRow } from "@/lib/types";
import { ResultSetHeader, RowDataPacket } from "mysql2";

export async function getCollectors() {
  const [rows] = await pool.execute<CollectorRow[]>(
    "SELECT * FROM collectors WHERE deleted_at IS NULL ORDER BY priority ASC, created_at ASC"
  );
  return rows;
}

export async function getCollectorById(id: number) {
  const [rows] = await pool.execute<CollectorRow[]>(
    "SELECT * FROM collectors WHERE id = ? AND deleted_at IS NULL LIMIT 1",
    [id]
  );
  return rows[0] || null;
}

export async function getCollectorByCollectorId(collectorId: string) {
  const [rows] = await pool.execute<CollectorRow[]>(
    "SELECT * FROM collectors WHERE collector_id = ? AND deleted_at IS NULL LIMIT 1",
    [collectorId]
  );
  return rows[0] || null;
}

/**
 * Same as `getCollectorByCollectorId` but returns rows even if
 * `deleted_at` is set. Used by `authenticateCollector` so it can
 * distinguish a truly-unknown JWT subject (`INVALID_TOKEN`) from a
 * soft-deleted one (`REVOKED`) and return a structured 401 body that
 * tells the connector GUI exactly why it was kicked off.
 *
 * Do NOT use this for any other purpose — every other read path should
 * respect the soft-delete tombstone.
 */
export async function getCollectorByCollectorIdIncludingDeleted(
  collectorId: string
) {
  const [rows] = await pool.execute<CollectorRow[]>(
    "SELECT * FROM collectors WHERE collector_id = ? LIMIT 1",
    [collectorId]
  );
  return rows[0] || null;
}

export async function getCollectorByActivationKeyHash(keyHash: string) {
  const [rows] = await pool.execute<CollectorRow[]>(
    "SELECT * FROM collectors WHERE activation_key_hash = ? AND deleted_at IS NULL LIMIT 1",
    [keyHash]
  );
  return rows[0] || null;
}

export async function createCollector(data: {
  collector_id: string;
  machine_name: string;
  activation_key_hash: string;
  priority: number;
}) {
  const [result] = await pool.execute<ResultSetHeader>(
    `INSERT INTO collectors (collector_id, machine_name, activation_key_hash, priority)
     VALUES (?, ?, ?, ?)`,
    [data.collector_id, data.machine_name, data.activation_key_hash, data.priority]
  );
  return result.insertId;
}

export async function updateCollector(
  id: number,
  data: Partial<{
    machine_name: string;
    token_hash: string;
    priority: number;
    is_active: boolean;
    activation_key_hash: string | null;
  }>
) {
  const fields: string[] = [];
  const values: (string | number | boolean | null)[] = [];

  for (const [key, val] of Object.entries(data)) {
    if (val !== undefined) {
      fields.push(`${key} = ?`);
      values.push(val as string | number | boolean | null);
    }
  }

  if (fields.length === 0) return;
  values.push(id);
  await pool.execute(
    `UPDATE collectors SET ${fields.join(", ")} WHERE id = ?`,
    values
  );
}

export async function updateCollectorHeartbeat(collectorId: string) {
  await pool.execute(
    "UPDATE collectors SET last_heartbeat_at = UTC_TIMESTAMP() WHERE collector_id = ?",
    [collectorId]
  );
}

/**
 * Mark an SSE-only connector offline when its event stream closes.
 * Only affects rows still in `connection_mode = 'sse'` — connectors
 * running both channels keep their poll-driven heartbeat untouched.
 */
export async function markCollectorOfflineOnSseDisconnect(
  collectorId: string
) {
  await pool.execute(
    `UPDATE collectors
        SET last_heartbeat_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 86400 SECOND)
      WHERE collector_id = ?
        AND connection_mode = 'sse'`,
    [collectorId]
  );
}

export async function getOnlineCollectorsOrdered(thresholdSeconds: number) {
  const [rows] = await pool.execute<CollectorRow[]>(
    `SELECT * FROM collectors
      WHERE is_active = 1 AND deleted_at IS NULL
       AND last_heartbeat_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? SECOND)
     ORDER BY priority ASC`,
    [thresholdSeconds]
  );
  return rows;
}

export async function getNextAvailablePriority() {
  const [rows] = await pool.execute<RowDataPacket[]>(
    "SELECT MAX(priority) as max_priority FROM collectors WHERE deleted_at IS NULL"
  );
  return (rows[0]?.max_priority || 0) + 1;
}

export async function reorderCollectorPriorities(
  orderedIds: { id: number; priority: number }[]
) {
  for (const item of orderedIds) {
    await pool.execute(
      "UPDATE collectors SET priority = ? WHERE id = ?",
      [item.priority, item.id]
    );
  }
}

export async function softDeleteCollector(id: number) {
  await pool.execute(
    "UPDATE collectors SET deleted_at = UTC_TIMESTAMP(), is_active = 0 WHERE id = ? AND deleted_at IS NULL",
    [id]
  );
}

/** Active primary connector (`priority = 1`). */
export async function getPrimaryCollector() {
  const [rows] = await pool.execute<CollectorRow[]>(
    `SELECT * FROM collectors
      WHERE priority = 1 AND is_active = 1 AND deleted_at IS NULL
      ORDER BY id ASC
      LIMIT 1`
  );
  return rows[0] || null;
}

export async function setCollectorOfflineState(
  id: number,
  state: { offline_since: Date | null; offline_alert_level: number }
) {
  await pool.execute(
    `UPDATE collectors
        SET offline_since = ?, offline_alert_level = ?
      WHERE id = ?`,
    [state.offline_since, state.offline_alert_level, id]
  );
}
