import { pool } from "@/lib/db";
import { ServiceHistoryRow } from "@/lib/types";
import { ResultSetHeader } from "mysql2";

export async function getServiceHistory(serviceId: number) {
  const [rows] = await pool.execute<ServiceHistoryRow[]>(
    `SELECT sh.*, u.name as editor_name
     FROM service_history sh
     LEFT JOIN users u ON sh.edited_by = u.id
     WHERE sh.service_id = ?
     ORDER BY sh.created_at DESC`,
    [serviceId]
  );
  return rows;
}

export async function createHistoryEntry(data: {
  service_id: number;
  edited_by: number;
  field_changed: string;
  old_value: string | null;
  new_value: string | null;
  note: string | null;
}) {
  const [result] = await pool.execute<ResultSetHeader>(
    `INSERT INTO service_history (service_id, edited_by, field_changed, old_value, new_value, note)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      data.service_id,
      data.edited_by,
      data.field_changed,
      data.old_value,
      data.new_value,
      data.note,
    ]
  );
  return result.insertId;
}
