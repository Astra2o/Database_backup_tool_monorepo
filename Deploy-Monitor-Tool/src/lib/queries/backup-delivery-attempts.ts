import { pool } from "@/lib/db";
import { BackupDeliveryAttemptRow } from "@/lib/types";
import { ResultSetHeader } from "mysql2";

export async function createAttempt(data: {
  backup_id: number;
  collector_id: number;
  attempt_no: number;
}) {
  const [result] = await pool.execute<ResultSetHeader>(
    `INSERT INTO backup_delivery_attempts (backup_id, collector_id, attempt_no)
     VALUES (?, ?, ?)`,
    [data.backup_id, data.collector_id, data.attempt_no]
  );
  return result.insertId;
}

export async function updateAttempt(
  id: number,
  data: {
    status: string;
    error_message?: string | null;
  }
) {
  await pool.execute(
    `UPDATE backup_delivery_attempts SET status = ?, responded_at = UTC_TIMESTAMP(), error_message = ? WHERE id = ?`,
    [data.status, data.error_message || null, id]
  );
}

export async function getAttemptsByBackupId(backupId: number) {
  const [rows] = await pool.execute<BackupDeliveryAttemptRow[]>(
    `SELECT bda.*, c.machine_name as collector_machine_name
     FROM backup_delivery_attempts bda
     LEFT JOIN collectors c ON bda.collector_id = c.id
     WHERE bda.backup_id = ?
     ORDER BY bda.attempt_no ASC`,
    [backupId]
  );
  return rows;
}

export async function getLatestAttemptForBackup(backupId: number) {
  const [rows] = await pool.execute<BackupDeliveryAttemptRow[]>(
    `SELECT * FROM backup_delivery_attempts
     WHERE backup_id = ?
     ORDER BY attempt_no DESC
     LIMIT 1`,
    [backupId]
  );
  return rows[0] || null;
}

export async function getAttemptCountForBackup(backupId: number): Promise<number> {
  const [rows] = await pool.execute<BackupDeliveryAttemptRow[]>(
    "SELECT COUNT(*) as cnt FROM backup_delivery_attempts WHERE backup_id = ?",
    [backupId]
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (rows[0] as any)?.cnt || 0;
}

export async function getAttemptedCollectorIds(backupId: number): Promise<number[]> {
  const [rows] = await pool.execute<BackupDeliveryAttemptRow[]>(
    "SELECT DISTINCT collector_id FROM backup_delivery_attempts WHERE backup_id = ?",
    [backupId]
  );
  return rows.map((r) => r.collector_id);
}
