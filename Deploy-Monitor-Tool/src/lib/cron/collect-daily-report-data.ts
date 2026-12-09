import { pool } from "@/lib/db";
import { RowDataPacket } from "mysql2";

export interface DailyReportData {
  report_date: string;
  total_servers: number;
  succeeded: number;
  partial: number;
  failed_jobs: number;
  delivery_failed: number;
  cancelled: number;
  manual_count: number;
  total_size_bytes: number;
  slowest_server_id: number | null;
  slowest_duration_seconds: number | null;
  breakdown: string;
  email_sent: boolean;
  slowest_server_name?: string | null;
}

/**
 * Aggregate backup_jobs / backups for a server-local day window.
 * `startUtc` / `endUtc` are half-open UTC bounds from `getLocalDayWindow`.
 */
export async function collectDailyReportData(
  reportDate: string,
  startUtc: string,
  endUtc: string
): Promise<DailyReportData> {
  const [jobStats] = await pool.execute<RowDataPacket[]>(
    `SELECT
      COUNT(DISTINCT bj.server_id) as total_servers,
      SUM(CASE WHEN bj.status = 'completed' THEN 1 ELSE 0 END) as succeeded,
      SUM(CASE WHEN bj.status = 'failed' THEN 1 ELSE 0 END) as failed_jobs,
      SUM(CASE WHEN bj.status = 'cancelled' THEN 1 ELSE 0 END) as cancelled,
      SUM(CASE WHEN bj.triggered_by != 'schedule' THEN 1 ELSE 0 END) as manual_count
    FROM backup_jobs bj
    WHERE bj.scheduled_for >= ? AND bj.scheduled_for < ?`,
    [startUtc, endUtc]
  );

  const [backupStats] = await pool.execute<RowDataPacket[]>(
    `SELECT
      SUM(CASE WHEN b.status = 'partial' THEN 1 ELSE 0 END) as partial,
      SUM(CASE WHEN b.status = 'failed' THEN 1 ELSE 0 END) as delivery_failed,
      COALESCE(SUM(b.file_size), 0) as total_size_bytes
    FROM backups b
    WHERE b.created_at >= ? AND b.created_at < ?`,
    [startUtc, endUtc]
  );

  const [slowest] = await pool.execute<RowDataPacket[]>(
    `SELECT bj.server_id, s.server_name,
       TIMESTAMPDIFF(SECOND, bj.started_at, bj.completed_at) as duration_seconds
     FROM backup_jobs bj
     LEFT JOIN servers s ON bj.server_id = s.id
     WHERE bj.scheduled_for >= ? AND bj.scheduled_for < ?
       AND bj.status = 'completed'
       AND bj.started_at IS NOT NULL
       AND bj.completed_at IS NOT NULL
     ORDER BY duration_seconds DESC
     LIMIT 1`,
    [startUtc, endUtc]
  );

  const [breakdown] = await pool.execute<RowDataPacket[]>(
    `SELECT bj.server_id, s.server_name, bj.status, bj.error_message,
       COALESCE(b.file_size, 0) as size,
       TIMESTAMPDIFF(SECOND, bj.started_at, COALESCE(bj.completed_at, UTC_TIMESTAMP())) as duration_seconds
     FROM backup_jobs bj
     LEFT JOIN servers s ON bj.server_id = s.id
     LEFT JOIN backups b ON b.job_id = bj.id
     WHERE bj.scheduled_for >= ? AND bj.scheduled_for < ?
     ORDER BY s.server_name`,
    [startUtc, endUtc]
  );

  const stats = jobStats[0] || {};
  const bStats = backupStats[0] || {};
  const slowestRow = slowest[0] || null;

  return {
    report_date: reportDate,
    total_servers: Number(stats.total_servers || 0),
    succeeded: Number(stats.succeeded || 0),
    partial: Number(bStats.partial || 0),
    failed_jobs: Number(stats.failed_jobs || 0),
    delivery_failed: Number(bStats.delivery_failed || 0),
    cancelled: Number(stats.cancelled || 0),
    manual_count: Number(stats.manual_count || 0),
    total_size_bytes: Number(bStats.total_size_bytes || 0),
    slowest_server_id: slowestRow?.server_id || null,
    slowest_duration_seconds: slowestRow?.duration_seconds || null,
    breakdown: JSON.stringify(breakdown),
    email_sent: false,
    slowest_server_name: slowestRow?.server_name || null,
  };
}
