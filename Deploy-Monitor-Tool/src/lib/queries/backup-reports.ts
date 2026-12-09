import { pool } from "@/lib/db";
import { BackupReportRow } from "@/lib/types";
import { RowDataPacket } from "mysql2";

/** True once the daily-report cron has written stats (`breakdown` set). */
export function isDailyReportComplete(
  report: Pick<BackupReportRow, "breakdown"> | null | undefined
): boolean {
  return report?.breakdown != null;
}

export async function getReports(limit = 90) {
  // mysql2 prepared statements reject `LIMIT ?` on some MySQL builds
  // ("Incorrect arguments to mysqld_stmt_execute") because the driver
  // sends it as a string. `limit` is internal, never user input, so
  // we coerce + clamp it and inline the integer — same pattern as
  // `getRecentBackupsForServer` in `backups.ts`.
  const safeLimit = Math.min(Math.max(1, Math.floor(Number(limit) || 90)), 365);
  const [rows] = await pool.execute<BackupReportRow[]>(
    `SELECT br.*, s.server_name as slowest_server_name
     FROM backup_reports br
     LEFT JOIN servers s ON br.slowest_server_id = s.id
     WHERE br.breakdown IS NOT NULL
     ORDER BY br.report_date DESC
     LIMIT ${safeLimit}`
  );
  return rows;
}

export async function getReportById(id: number) {
  const [rows] = await pool.execute<BackupReportRow[]>(
    `SELECT br.*, s.server_name as slowest_server_name
     FROM backup_reports br
     LEFT JOIN servers s ON br.slowest_server_id = s.id
     WHERE br.id = ? LIMIT 1`,
    [id]
  );
  return rows[0] || null;
}

export async function getReportByDate(date: string) {
  const [rows] = await pool.execute<BackupReportRow[]>(
    `SELECT br.*, s.server_name as slowest_server_name
     FROM backup_reports br
     LEFT JOIN servers s ON br.slowest_server_id = s.id
     WHERE br.report_date = ? LIMIT 1`,
    [date]
  );
  return rows[0] || null;
}

/** Report is stale when missing stats or last written more than `maxAgeMs` ago. */
export function isReportStale(
  report: Pick<BackupReportRow, "breakdown" | "updated_at" | "created_at"> | null,
  maxAgeMs = 30 * 60 * 1000
): boolean {
  if (!report || report.breakdown == null) return true;
  const anchor = report.updated_at ?? report.created_at;
  if (!anchor) return true;
  return Date.now() - new Date(anchor).getTime() > maxAgeMs;
}

export async function upsertReport(data: {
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
}) {
  const [existing] = await pool.execute<RowDataPacket[]>(
    "SELECT id FROM backup_reports WHERE report_date = ? LIMIT 1",
    [data.report_date]
  );

  if (existing.length > 0) {
    await pool.execute(
      `UPDATE backup_reports SET
        total_servers = ?, succeeded = ?, partial = ?, failed_jobs = ?,
        delivery_failed = ?, cancelled = ?, manual_count = ?,
        total_size_bytes = ?, slowest_server_id = ?, slowest_duration_seconds = ?,
        breakdown = ?, email_sent = ?, updated_at = UTC_TIMESTAMP()
       WHERE report_date = ?`,
      [
        data.total_servers, data.succeeded, data.partial, data.failed_jobs,
        data.delivery_failed, data.cancelled, data.manual_count,
        data.total_size_bytes, data.slowest_server_id, data.slowest_duration_seconds,
        data.breakdown, data.email_sent,
        data.report_date,
      ]
    );
    return existing[0].id;
  }

  const [result] = await pool.execute<RowDataPacket[]>(
    `INSERT INTO backup_reports (report_date, total_servers, succeeded, partial, failed_jobs, delivery_failed, cancelled, manual_count, total_size_bytes, slowest_server_id, slowest_duration_seconds, breakdown, email_sent)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      data.report_date, data.total_servers, data.succeeded, data.partial,
      data.failed_jobs, data.delivery_failed, data.cancelled, data.manual_count,
      data.total_size_bytes, data.slowest_server_id, data.slowest_duration_seconds,
      data.breakdown, data.email_sent,
    ]
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (result as any).insertId;
}

/** Mark that today's report received the scheduled end-of-day refresh. */
export async function markEodRefreshed(reportDate: string): Promise<void> {
  await pool.execute(
    `UPDATE backup_reports SET eod_refreshed_at = UTC_TIMESTAMP() WHERE report_date = ?`,
    [reportDate]
  );
}

export function wasEodRefreshedToday(
  report: Pick<BackupReportRow, "eod_refreshed_at"> | null | undefined
): boolean {
  if (!report?.eod_refreshed_at) return false;
  const refreshed = new Date(report.eod_refreshed_at);
  const now = new Date();
  return (
    refreshed.getFullYear() === now.getFullYear() &&
    refreshed.getMonth() === now.getMonth() &&
    refreshed.getDate() === now.getDate()
  );
}

/**
 * Atomically mark the completion-summary email as sent for `date`.
 * Returns `true` only when this call was the one that flipped the
 * flag from 0 → 1 — callers can use that as a "may I send now?"
 * lease to stay safe against concurrent ticks (e.g. two cron
 * intervals firing within the same second).
 *
 * Inserts a stub row when no report exists yet so we don't lose the
 * sentinel between the auto-detect tick and the next daily-report
 * upsert.
 */
export async function claimCompletionEmailLease(date: string): Promise<boolean> {
  const [existing] = await pool.execute<RowDataPacket[]>(
    "SELECT id, completion_email_sent FROM backup_reports WHERE report_date = ? LIMIT 1",
    [date]
  );

  if (existing.length === 0) {
    try {
      await pool.execute(
        `INSERT INTO backup_reports (report_date, completion_email_sent) VALUES (?, true)`,
        [date]
      );
      return true;
    } catch {
      // Lost the race against a concurrent inserter — fall through
      // to the UPDATE branch which respects the existing flag.
    }
  }

  const [result] = await pool.execute(
    `UPDATE backup_reports
       SET completion_email_sent = true
     WHERE report_date = ? AND completion_email_sent = false`,
    [date]
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (result as any).affectedRows > 0;
}

/**
 * Re-open the lease (set the flag back to false). Only invoked when
 * the actual email send fails so the next tick can retry — keeps the
 * lease pattern safe to retry without spamming on success.
 */
export async function releaseCompletionEmailLease(date: string): Promise<void> {
  await pool.execute(
    `UPDATE backup_reports
       SET completion_email_sent = false
     WHERE report_date = ?`,
    [date]
  );
}
