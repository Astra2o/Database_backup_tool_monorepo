import { pool } from "@/lib/db";
import { MonitoredSiteRow, MonitorEmailRow, MonitorAlertRow } from "@/lib/types";
import { ResultSetHeader, RowDataPacket } from "mysql2";

// ── Monitored Sites ──

export async function getAllMonitoredSites() {
  const [rows] = await pool.execute<MonitoredSiteRow[]>(
    `SELECT ms.*, u.name as created_by_name
     FROM monitored_sites ms
     LEFT JOIN users u ON ms.created_by = u.id
     ORDER BY ms.is_down DESC, ms.created_at DESC`
  );
  return rows;
}

export async function getActiveMonitoredSites() {
  const [rows] = await pool.execute<MonitoredSiteRow[]>(
    `SELECT * FROM monitored_sites WHERE status = 'active' ORDER BY id`
  );
  return rows;
}

export async function getMonitoredSiteById(id: number) {
  const [rows] = await pool.execute<MonitoredSiteRow[]>(
    "SELECT * FROM monitored_sites WHERE id = ? LIMIT 1",
    [id]
  );
  return rows[0] || null;
}

export async function createMonitoredSite(data: {
  url: string;
  keyword: string;
  created_by: number;
}) {
  const [result] = await pool.execute<ResultSetHeader>(
    "INSERT INTO monitored_sites (url, keyword, created_by) VALUES (?, ?, ?)",
    [data.url, data.keyword, data.created_by]
  );
  return result.insertId;
}

export async function updateMonitoredSite(
  id: number,
  data: { url?: string; keyword?: string; status?: string }
) {
  const fields: string[] = [];
  const values: (string | number | null)[] = [];

  if (data.url !== undefined) {
    fields.push("url = ?");
    values.push(data.url);
  }
  if (data.keyword !== undefined) {
    fields.push("keyword = ?");
    values.push(data.keyword);
  }
  if (data.status !== undefined) {
    fields.push("status = ?");
    values.push(data.status);
  }

  if (fields.length === 0) return;

  values.push(id);
  await pool.execute(
    `UPDATE monitored_sites SET ${fields.join(", ")} WHERE id = ?`,
    values
  );
}

export async function deleteMonitoredSite(id: number) {
  await pool.execute("DELETE FROM monitored_sites WHERE id = ?", [id]);
}

export async function updateSiteCheckResult(
  id: number,
  data: {
    is_down: boolean;
    consecutive_failures: number;
    consecutive_successes: number;
    last_response_time: number | null;
  }
) {
  await pool.execute(
    `UPDATE monitored_sites
     SET last_checked = NOW(), is_down = ?, consecutive_failures = ?, consecutive_successes = ?, last_response_time = ?
     WHERE id = ?`,
    [data.is_down, data.consecutive_failures, data.consecutive_successes, data.last_response_time, id]
  );
}

export async function getMonitoringStats() {
  const [rows] = await pool.execute<RowDataPacket[]>(`
    SELECT
      COUNT(*) as total,
      SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) as active,
      SUM(CASE WHEN is_down = true AND status = 'active' THEN 1 ELSE 0 END) as down,
      SUM(CASE WHEN is_down = false AND status = 'active' THEN 1 ELSE 0 END) as up,
      SUM(CASE WHEN status = 'paused' THEN 1 ELSE 0 END) as paused
    FROM monitored_sites
  `);
  return rows[0];
}

// ── Monitor Emails ──

export async function getAllMonitorEmails() {
  const [rows] = await pool.execute<MonitorEmailRow[]>(
    "SELECT * FROM monitor_emails ORDER BY created_at DESC"
  );
  return rows;
}

export async function createMonitorEmail(email: string) {
  const [result] = await pool.execute<ResultSetHeader>(
    "INSERT INTO monitor_emails (email) VALUES (?)",
    [email]
  );
  return result.insertId;
}

export async function deleteMonitorEmail(id: number) {
  await pool.execute("DELETE FROM monitor_emails WHERE id = ?", [id]);
}

// ── Monitor Alerts ──

export async function getMonitorAlerts(limit = 100) {
  const safeLimit = Math.max(1, Math.min(1000, Math.floor(Number(limit) || 100)));
  const [rows] = await pool.query<MonitorAlertRow[]>(
    `SELECT ma.*, ms.url as site_url
     FROM monitor_alerts ma
     LEFT JOIN monitored_sites ms ON ma.site_id = ms.id
     ORDER BY ma.created_at DESC
     LIMIT ${safeLimit}`
  );
  return rows;
}

export async function createMonitorAlert(data: {
  site_id: number;
  type: "down" | "recovery";
  message: string;
  email_sent: boolean;
}) {
  const [result] = await pool.execute<ResultSetHeader>(
    "INSERT INTO monitor_alerts (site_id, type, message, email_sent) VALUES (?, ?, ?, ?)",
    [data.site_id, data.type, data.message, data.email_sent]
  );
  return result.insertId;
}

export async function getAlertsBysite(siteId: number) {
  const [rows] = await pool.execute<MonitorAlertRow[]>(
    `SELECT * FROM monitor_alerts WHERE site_id = ? ORDER BY created_at DESC LIMIT 50`,
    [siteId]
  );
  return rows;
}
