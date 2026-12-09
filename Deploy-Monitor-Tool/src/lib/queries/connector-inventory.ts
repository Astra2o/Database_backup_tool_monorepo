import { pool } from "@/lib/db";
import {
  BackupRow,
  ConnectorBackupInventoryRow,
  ServerRow,
} from "@/lib/types";
import { RowDataPacket, ResultSetHeader } from "mysql2";
import { policyFromCollectorRow } from "@/lib/retention/compute-retained-backups";

export interface InventorySyncEntry {
  backupId: string;
  serverId: number;
  fileSizeBytes?: number | null;
  retentionTier?: "daily" | "weekly" | "yearly" | null;
}

export interface StoredBackupConnectorCopy {
  collectorId: number;
  collectorName: string;
  downloadedAt: string | null;
  reportedAt: string | null;
  retentionTier: "daily" | "weekly" | "yearly" | null;
  inventorySynced: boolean;
}

export interface StoredBackupForServer {
  id: number;
  backup_id: string;
  file_name: string;
  file_size: number;
  status: string;
  partial_reason: string | null;
  created_at: string;
  storedOn: StoredBackupConnectorCopy[];
}

export interface CollectorInventoryRow extends RowDataPacket {
  backup_id: number;
  backup_uuid: string;
  server_id: number;
  server_name: string;
  project_label: string | null;
  file_name: string;
  file_size: number;
  backup_status: string;
  backup_created_at: Date;
  reported_at: Date;
  file_size_bytes: number | null;
  retention_tier: "daily" | "weekly" | "yearly" | null;
  downloaded_at: Date | null;
}

/**
 * Full replace sync: upsert reported entries, delete rows not in payload.
 */
export async function syncConnectorInventory(
  collectorId: number,
  reportedAt: Date,
  entries: InventorySyncEntry[]
): Promise<{ accepted: number; removed: number; skipped: number }> {
  const conn = await pool.getConnection();
  let accepted = 0;
  let skipped = 0;

  try {
    await conn.beginTransaction();

    const backupIdMap = new Map<string, { id: number; server_id: number }>();
    if (entries.length > 0) {
      const uuids = [...new Set(entries.map((e) => e.backupId))];
      const placeholders = uuids.map(() => "?").join(",");
      const [backupRows] = await conn.execute<
        (RowDataPacket & { id: number; backup_id: string; server_id: number })[]
      >(
        `SELECT id, backup_id, server_id FROM backups WHERE backup_id IN (${placeholders})`,
        uuids
      );
      for (const row of backupRows) {
        backupIdMap.set(row.backup_id, {
          id: row.id,
          server_id: row.server_id,
        });
      }
    }

    const keptBackupIds: number[] = [];

    for (const entry of entries) {
      const resolved = backupIdMap.get(entry.backupId);
      if (!resolved) {
        skipped++;
        continue;
      }
      if (resolved.server_id !== entry.serverId) {
        skipped++;
        continue;
      }

      keptBackupIds.push(resolved.id);
      await conn.execute(
        `INSERT INTO connector_backup_inventory
           (collector_id, backup_id, server_id, reported_at,
            file_size_bytes, retention_tier)
         VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           server_id = VALUES(server_id),
           reported_at = VALUES(reported_at),
           file_size_bytes = VALUES(file_size_bytes),
           retention_tier = VALUES(retention_tier)`,
        [
          collectorId,
          resolved.id,
          entry.serverId,
          reportedAt,
          entry.fileSizeBytes ?? null,
          entry.retentionTier ?? null,
        ]
      );
      accepted++;
    }

    let removed = 0;
    if (keptBackupIds.length === 0) {
      const [delResult] = await conn.execute<ResultSetHeader>(
        `DELETE FROM connector_backup_inventory WHERE collector_id = ?`,
        [collectorId]
      );
      removed = delResult.affectedRows;
    } else {
      const placeholders = keptBackupIds.map(() => "?").join(",");
      const [delResult] = await conn.execute<ResultSetHeader>(
        `DELETE FROM connector_backup_inventory
         WHERE collector_id = ?
           AND backup_id NOT IN (${placeholders})`,
        [collectorId, ...keptBackupIds]
      );
      removed = delResult.affectedRows;
    }

    await conn.execute(
      `UPDATE collectors SET inventory_reported_at = ? WHERE id = ?`,
      [reportedAt, collectorId]
    );

    await conn.commit();
    return { accepted, removed, skipped };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/** Inventory rows for one connector — connector detail page. */
export async function getInventoryForCollector(
  collectorId: number
): Promise<CollectorInventoryRow[]> {
  const [rows] = await pool.execute<CollectorInventoryRow[]>(
    `SELECT
       cbi.backup_id,
       b.backup_id AS backup_uuid,
       cbi.server_id,
       s.server_name,
       s.project_label,
       b.file_name,
       b.file_size,
       b.status AS backup_status,
       b.created_at AS backup_created_at,
       cbi.reported_at,
       cbi.file_size_bytes,
       cbi.retention_tier,
       bcd.downloaded_at
     FROM connector_backup_inventory cbi
     INNER JOIN backups b ON b.id = cbi.backup_id
     INNER JOIN servers s ON s.id = cbi.server_id
     LEFT JOIN backup_connector_downloads bcd
       ON bcd.backup_id = cbi.backup_id
      AND bcd.collector_id = cbi.collector_id
      AND bcd.state = 'downloaded'
     WHERE cbi.collector_id = ?
     ORDER BY b.created_at DESC`,
    [collectorId]
  );
  return rows;
}

/** Active servers with optional retention override — connector detail. */
export async function getActiveServersForInventory(): Promise<ServerRow[]> {
  const [rows] = await pool.execute<ServerRow[]>(
    `SELECT s.*, a.hostname AS agent_hostname
     FROM servers s
     LEFT JOIN agents a ON a.id = s.agent_id
     WHERE s.deleted_at IS NULL AND s.is_active = 1
     ORDER BY s.server_name ASC`
  );
  return rows;
}

/**
 * Agent page — backups currently reported by connectors, aggregated.
 * Falls back to ledger `downloaded` rows when no inventory sync exists.
 */
export async function getStoredBackupsForServer(
  serverId: number,
  limit = 50
): Promise<StoredBackupForServer[]> {
  const safeLimit = Math.min(Math.max(1, Math.floor(Number(limit) || 50)), 100);

  const [invRows] = await pool.execute<
    (RowDataPacket & {
      backup_id: number;
      backup_uuid: string;
      file_name: string;
      file_size: number;
      status: string;
      partial_reason: string | null;
      created_at: Date;
      collector_id: number;
      collector_name: string;
      downloaded_at: Date | null;
      reported_at: Date | null;
      retention_tier: "daily" | "weekly" | "yearly" | null;
    })[]
  >(
    `SELECT
       b.id AS backup_id,
       b.backup_id AS backup_uuid,
       b.file_name,
       b.file_size,
       b.status,
       b.partial_reason,
       b.created_at,
       c.id AS collector_id,
       c.machine_name AS collector_name,
       bcd.downloaded_at,
       cbi.reported_at,
       cbi.retention_tier
     FROM connector_backup_inventory cbi
     INNER JOIN backups b ON b.id = cbi.backup_id
     INNER JOIN collectors c ON c.id = cbi.collector_id
     LEFT JOIN backup_connector_downloads bcd
       ON bcd.backup_id = cbi.backup_id
      AND bcd.collector_id = cbi.collector_id
      AND bcd.state = 'downloaded'
     WHERE cbi.server_id = ?
       AND c.deleted_at IS NULL
     ORDER BY b.created_at DESC
     LIMIT ${safeLimit * 10}`,
    [serverId]
  );

  if (invRows.length > 0) {
    return aggregateStoredBackups(invRows, safeLimit);
  }

  // Fallback: ledger-only (inventory not synced yet).
  const [ledgerRows] = await pool.execute<
    (RowDataPacket & {
      backup_id: number;
      backup_uuid: string;
      file_name: string;
      file_size: number;
      status: string;
      partial_reason: string | null;
      created_at: Date;
      collector_id: number;
      collector_name: string;
      downloaded_at: Date | null;
    })[]
  >(
    `SELECT
       b.id AS backup_id,
       b.backup_id AS backup_uuid,
       b.file_name,
       b.file_size,
       b.status,
       b.partial_reason,
       b.created_at,
       c.id AS collector_id,
       c.machine_name AS collector_name,
       bcd.downloaded_at
     FROM backup_connector_downloads bcd
     INNER JOIN backups b ON b.id = bcd.backup_id
     INNER JOIN collectors c ON c.id = bcd.collector_id
     WHERE b.server_id = ?
       AND bcd.state = 'downloaded'
       AND c.deleted_at IS NULL
     ORDER BY b.created_at DESC
     LIMIT ${safeLimit * 10}`,
    [serverId]
  );

  const mapped = ledgerRows.map((r) => ({
    ...r,
    reported_at: null as Date | null,
    retention_tier: null as "daily" | "weekly" | "yearly" | null,
  }));

  return aggregateStoredBackups(mapped, safeLimit, false);
}

function aggregateStoredBackups(
  rows: {
    backup_id: number;
    backup_uuid: string;
    file_name: string;
    file_size: number;
    status: string;
    partial_reason: string | null;
    created_at: Date;
    collector_id: number;
    collector_name: string;
    downloaded_at: Date | null;
    reported_at: Date | null;
    retention_tier: "daily" | "weekly" | "yearly" | null;
  }[],
  limit: number,
  inventorySynced = true
): StoredBackupForServer[] {
  const byBackup = new Map<number, StoredBackupForServer>();

  for (const row of rows) {
    let entry = byBackup.get(row.backup_id);
    if (!entry) {
      entry = {
        id: row.backup_id,
        backup_id: row.backup_uuid,
        file_name: row.file_name,
        file_size: row.file_size,
        status: row.status,
        partial_reason: row.partial_reason,
        created_at:
          row.created_at instanceof Date
            ? row.created_at.toISOString()
            : String(row.created_at),
        storedOn: [],
      };
      byBackup.set(row.backup_id, entry);
    }

    entry.storedOn.push({
      collectorId: row.collector_id,
      collectorName: row.collector_name,
      downloadedAt: row.downloaded_at
        ? row.downloaded_at instanceof Date
          ? row.downloaded_at.toISOString()
          : String(row.downloaded_at)
        : null,
      reportedAt: row.reported_at
        ? row.reported_at instanceof Date
          ? row.reported_at.toISOString()
          : String(row.reported_at)
        : null,
      retentionTier: row.retention_tier,
      inventorySynced,
    });
  }

  return [...byBackup.values()]
    .sort(
      (a, b) =>
        new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
    )
    .slice(0, limit);
}

export async function getCollectorRetentionPolicy(collectorId: number) {
  const [rows] = await pool.execute<
    (RowDataPacket & {
      retention_daily_days: number;
      retention_weekly_sundays: number;
      retention_yearly_slots: number;
    })[]
  >(
    `SELECT retention_daily_days, retention_weekly_sundays, retention_yearly_slots
     FROM collectors WHERE id = ? LIMIT 1`,
    [collectorId]
  );
  const row = rows[0];
  if (!row) return null;
  return policyFromCollectorRow(row);
}

export async function updateCollectorRetention(
  collectorId: number,
  data: {
    retention_daily_days: number;
    retention_weekly_sundays: number;
    retention_yearly_slots: number;
  }
) {
  await pool.execute(
    `UPDATE collectors
        SET retention_daily_days = ?,
            retention_weekly_sundays = ?,
            retention_yearly_slots = ?
      WHERE id = ?`,
    [
      data.retention_daily_days,
      data.retention_weekly_sundays,
      data.retention_yearly_slots,
      collectorId,
    ]
  );
}

export async function countInventoryRowsForCollector(
  collectorId: number
): Promise<number> {
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT COUNT(*) AS cnt FROM connector_backup_inventory WHERE collector_id = ?`,
    [collectorId]
  );
  return Number(rows[0]?.cnt || 0);
}

export type { ConnectorBackupInventoryRow, BackupRow };
