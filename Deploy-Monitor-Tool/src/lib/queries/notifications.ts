import { pool } from "@/lib/db";
import { NotificationRow } from "@/lib/types";
import { ResultSetHeader, RowDataPacket } from "mysql2";

export async function getNotifications(onlyUnread = false) {
  let query = `
    SELECT n.*, s.name as service_name, s.service_type
    FROM notifications n
    LEFT JOIN services s ON n.service_id = s.id
  `;
  if (onlyUnread) {
    query += " WHERE n.is_read = false";
  }
  query += " ORDER BY n.created_at DESC LIMIT 100";

  const [rows] = await pool.execute<NotificationRow[]>(query);
  return rows;
}

export async function getUnreadCount() {
  const [rows] = await pool.execute<RowDataPacket[]>(
    "SELECT COUNT(*) as count FROM notifications WHERE is_read = false"
  );
  return rows[0].count as number;
}

export async function markAsRead(id: number) {
  await pool.execute("UPDATE notifications SET is_read = true WHERE id = ?", [
    id,
  ]);
}

export async function markAllAsRead() {
  await pool.execute("UPDATE notifications SET is_read = true WHERE is_read = false");
}

export async function createNotification(data: {
  service_id: number;
  type: "expiry_warning" | "expired";
  message: string;
}) {
  const [result] = await pool.execute<ResultSetHeader>(
    `INSERT INTO notifications (service_id, type, message) VALUES (?, ?, ?)`,
    [data.service_id, data.type, data.message]
  );
  return result.insertId;
}

export async function getExpiringServices(days: number) {
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT s.*, u.name as created_by_name
     FROM services s
     LEFT JOIN users u ON s.created_by = u.id
     WHERE s.expiry_date IS NOT NULL
       AND s.expiry_date <= DATE_ADD(CURDATE(), INTERVAL ? DAY)
       AND s.expiry_date >= DATE_SUB(CURDATE(), INTERVAL 7 DAY)
       AND s.status IN ('active', 'suspended')
     ORDER BY s.expiry_date ASC`,
    [days]
  );
  return rows;
}

export async function markNotificationEmailSent(id: number) {
  await pool.execute(
    "UPDATE notifications SET email_sent = true WHERE id = ?",
    [id]
  );
}

export async function hasRecentNotification(
  serviceId: number,
  type: string,
  withinHours = 24
) {
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT id FROM notifications
     WHERE service_id = ? AND type = ? AND created_at > DATE_SUB(NOW(), INTERVAL ? HOUR)
     LIMIT 1`,
    [serviceId, type, withinHours]
  );
  return (rows as Array<unknown>).length > 0;
}
