import { pool } from "@/lib/db";
import { SettingRow } from "@/lib/types";
import { decryptSecret, encryptSecret } from "@/lib/crypto";
import { RowDataPacket } from "mysql2";

// ─── Backup zip password ──────────────────────────────────────────
//
// Two settings keys cooperate to manage the global backup zip password:
//
//   - `backup_zip_password_encrypted` — a single base64 ciphertext
//     produced by `encryptSecret` over the current plaintext. Empty /
//     missing row = no encryption (legacy plaintext zip).
//   - `backup_zip_password_history` — JSON-encoded array of the last
//     three rotated-out values, most-recent first. Each entry is
//     `{ encrypted, set_at, set_by_user_id }` so we can show the
//     admin "this was the password set on date X" without ever
//     persisting plaintext.
//
// The plaintext is only ever in memory inside Monitool when (a) the
// admin is viewing the Settings page or (b) the dispatcher is about
// to ship the value to an agent. Decrypt errors are caught at the
// helper boundary so a corrupt row can't bring down the dispatcher.

const ZIP_PASSWORD_KEY = "backup_zip_password_encrypted";
const ZIP_PASSWORD_HISTORY_KEY = "backup_zip_password_history";
const ZIP_PASSWORD_HISTORY_MAX = 3;

export interface BackupZipPasswordHistoryEntry {
  password: string;
  set_at: string;
  set_by_user_id: number | null;
  set_by_name?: string | null;
}

interface RawHistoryEntry {
  encrypted: string;
  set_at: string;
  set_by_user_id: number | null;
}

export async function getSetting(key: string) {
  const [rows] = await pool.execute<SettingRow[]>(
    "SELECT * FROM settings WHERE setting_key = ? LIMIT 1",
    [key]
  );
  return rows[0]?.value || null;
}

export async function getAllSettings() {
  const [rows] = await pool.execute<SettingRow[]>(
    "SELECT * FROM settings ORDER BY setting_key"
  );
  return rows;
}

export async function updateSetting(
  key: string,
  value: string,
  updatedBy: number
) {
  await pool.execute(
    `INSERT INTO settings (setting_key, value, updated_by)
     VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE value = VALUES(value), updated_by = VALUES(updated_by)`,
    [key, value, updatedBy]
  );
}

export async function getBackupSettings() {
  const keys = [
    "backup_schedule_time",
    "backup_window_minutes",
    "backup_max_concurrent",
    "backup_upload_max_concurrent",
    "backup_temp_dir",
    "backup_failover_timeout_minutes",
    "backup_chunk_size_bytes",
    "backup_collector_offline_threshold_seconds",
    "backup_alert_recipients",
    "backup_alert_on_job_failure",
    "backup_alert_on_partial",
    "backup_alert_on_delivery_failure",
    "backup_send_daily_report",
    "backup_daily_report_time",
    "backup_send_completion_summary",
    "backup_completion_summary_fallback_time",
    "backup_max_collectors",
    // Connector Phase 1 (≥2-of-N retention, polling fallback, GUI cache)
    "backup_min_collector_downloads_to_delete",
    "backup_collector_polling_interval_seconds",
    "backup_pending_backup_max_age_hours",
    "backup_alert_on_under_distributed_after_hours",
    "backup_collector_servers_cache_ttl_seconds",
  ];

  const [rows] = await pool.execute<SettingRow[]>(
    `SELECT * FROM settings WHERE setting_key IN (${keys.map(() => "?").join(",")})`,
    keys
  );

  const map: Record<string, string> = {};
  for (const row of rows) {
    map[row.setting_key] = row.value;
  }

  return {
    backup_schedule_time: map.backup_schedule_time || "12:00",
    /**
     * Phase E note: this is no longer a linear *stagger* window. The
     * scheduler now picks a uniform random jitter in `[0, window)` for
     * every server's `scheduled_for`, so the entire fleet gets
     * dispatched within this many minutes of `backup_schedule_time`.
     * Default lowered to 1 minute now that upload bandwidth is gated
     * by `backup_upload_max_concurrent`.
     */
    backup_window_minutes: parseInt(map.backup_window_minutes || "1"),
    backup_max_concurrent: parseInt(map.backup_max_concurrent || "20"),
    /**
     * Phase E — sliding-window cap on simultaneous backup uploads from
     * agents to Monitool. The upload-permit dispatcher only issues
     * `POST /api/v1/upload-now` when `count(active uploads) < this`.
     */
    backup_upload_max_concurrent: parseInt(map.backup_upload_max_concurrent || "10"),
    backup_temp_dir: map.backup_temp_dir || "./storage/temp",
    backup_failover_timeout_minutes: parseInt(map.backup_failover_timeout_minutes || "10"),
    backup_chunk_size_bytes: parseInt(map.backup_chunk_size_bytes || "10485760"),
    // Default bumped from 120 → 180 with Phase 1 to accommodate the
    // 2-minute polling cadence + a 30-second grace window.
    backup_collector_offline_threshold_seconds: parseInt(map.backup_collector_offline_threshold_seconds || "180"),
    backup_alert_recipients: map.backup_alert_recipients || "",
    backup_alert_on_job_failure: map.backup_alert_on_job_failure !== "0",
    backup_alert_on_partial: map.backup_alert_on_partial !== "0",
    backup_alert_on_delivery_failure: map.backup_alert_on_delivery_failure !== "0",
    backup_send_daily_report: map.backup_send_daily_report !== "0",
    /** End-of-day refresh time — re-aggregates the report row (default 23:59). */
    backup_daily_report_time: map.backup_daily_report_time || "23:59",
    /**
     * Completion summary email — fires automatically as soon as today's
     * scheduled run finishes. Also creates the report row and sends
     * the digest email when `backup_send_daily_report` is enabled.
     * Fallback time below if auto-detect never trips.
     */
    backup_send_completion_summary: map.backup_send_completion_summary !== "0",
    backup_completion_summary_fallback_time:
      map.backup_completion_summary_fallback_time || "17:30",
    backup_max_collectors: parseInt(map.backup_max_collectors || "6"),
    /** ≥N-of-M retention threshold for `fully_distributed`. */
    backup_min_collector_downloads_to_delete: parseInt(
      map.backup_min_collector_downloads_to_delete || "2"
    ),
    /** Returned to the connector in `/register` and `/poll`. */
    backup_collector_polling_interval_seconds: parseInt(
      map.backup_collector_polling_interval_seconds || "120"
    ),
    /** TTL for backups stuck below `required_download_count`. */
    backup_pending_backup_max_age_hours: parseInt(
      map.backup_pending_backup_max_age_hours || "72"
    ),
    /** "Awaiting second connector" warning email threshold. */
    backup_alert_on_under_distributed_after_hours: parseInt(
      map.backup_alert_on_under_distributed_after_hours || "24"
    ),
    /** Returned in `/api/collector/servers` so the connector knows when to refresh. */
    backup_collector_servers_cache_ttl_seconds: parseInt(
      map.backup_collector_servers_cache_ttl_seconds || "86400"
    ),
  };
}

/**
 * Returns the current decrypted backup zip password, or `null` when
 * it isn't set or fails to decrypt. Decrypt failures are swallowed
 * (logged) so a corrupt row never breaks the dispatcher — the worst
 * case is an unencrypted backup, which matches the "no password
 * configured" behaviour.
 */
export async function getBackupZipPassword(): Promise<string | null> {
  const ciphertext = await getSetting(ZIP_PASSWORD_KEY);
  if (!ciphertext) return null;
  try {
    return decryptSecret(ciphertext);
  } catch (err) {
    console.error(
      "[settings] Failed to decrypt backup_zip_password_encrypted; treating as unset:",
      err
    );
    return null;
  }
}

/**
 * Returns the rotated-out passwords most-recent-first. Each entry's
 * ciphertext is decrypted lazily; a row that fails to decrypt is
 * skipped (rather than dropped from the table) so a future operator
 * fix can resurrect it.
 */
export async function getBackupZipPasswordHistory(): Promise<
  BackupZipPasswordHistoryEntry[]
> {
  const raw = await getSetting(ZIP_PASSWORD_HISTORY_KEY);
  if (!raw) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.error(
      "[settings] backup_zip_password_history is not valid JSON; ignoring"
    );
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const out: BackupZipPasswordHistoryEntry[] = [];
  for (const entryUnknown of parsed) {
    const entry = entryUnknown as Partial<RawHistoryEntry>;
    if (typeof entry?.encrypted !== "string" || entry.encrypted.length === 0) {
      continue;
    }
    let plaintext: string;
    try {
      plaintext = decryptSecret(entry.encrypted);
    } catch (err) {
      console.error(
        "[settings] Skipping un-decryptable history entry:",
        err
      );
      continue;
    }
    out.push({
      password: plaintext,
      set_at: typeof entry.set_at === "string" ? entry.set_at : "",
      set_by_user_id:
        typeof entry.set_by_user_id === "number" ? entry.set_by_user_id : null,
    });
  }
  return out;
}

/**
 * Hydrates the optional `set_by_name` column on each history entry by
 * joining against `users` in a single query. Used by the Settings UI
 * which shows "set by Alice on …".
 */
export async function getBackupZipPasswordHistoryWithNames(): Promise<
  BackupZipPasswordHistoryEntry[]
> {
  const entries = await getBackupZipPasswordHistory();
  if (entries.length === 0) return entries;

  const ids = Array.from(
    new Set(
      entries
        .map((e) => e.set_by_user_id)
        .filter((v): v is number => typeof v === "number")
    )
  );
  if (ids.length === 0) return entries;

  interface UserNameRow extends RowDataPacket {
    id: number;
    name: string;
  }
  const [rows] = await pool.execute<UserNameRow[]>(
    `SELECT id, name FROM users WHERE id IN (${ids.map(() => "?").join(",")})`,
    ids
  );
  const nameById = new Map<number, string>();
  for (const row of rows) {
    nameById.set(row.id, row.name);
  }
  return entries.map((e) => ({
    ...e,
    set_by_name:
      e.set_by_user_id != null ? nameById.get(e.set_by_user_id) ?? null : null,
  }));
}

/**
 * Sets the active backup zip password and rotates the previous value
 * into history. Pass an empty string to disable encryption — the
 * previous active value (if any) still rotates into history so admins
 * can recover older backups.
 *
 * History is capped at the most-recent `ZIP_PASSWORD_HISTORY_MAX`
 * entries; older values fall off the end permanently.
 */
export async function setBackupZipPassword(
  newPlain: string,
  userId: number
): Promise<void> {
  const previousCipher = await getSetting(ZIP_PASSWORD_KEY);

  // Build the next history array. The previous value (if present and
  // non-empty) gets pushed onto the front. We keep the existing tail
  // verbatim — re-encrypting it would invalidate the recorded
  // `set_at` on every rotation, which is misleading.
  const historyRaw = await getSetting(ZIP_PASSWORD_HISTORY_KEY);
  let history: RawHistoryEntry[] = [];
  if (historyRaw) {
    try {
      const parsed = JSON.parse(historyRaw);
      if (Array.isArray(parsed)) {
        for (const entryUnknown of parsed) {
          const entry = entryUnknown as Partial<RawHistoryEntry>;
          if (typeof entry?.encrypted === "string" && entry.encrypted) {
            history.push({
              encrypted: entry.encrypted,
              set_at: typeof entry.set_at === "string" ? entry.set_at : "",
              set_by_user_id:
                typeof entry.set_by_user_id === "number"
                  ? entry.set_by_user_id
                  : null,
            });
          }
        }
      }
    } catch {
      // Corrupt history JSON is treated as empty so the rotation
      // still succeeds; the corrupt blob is overwritten below.
    }
  }
  if (previousCipher) {
    history.unshift({
      encrypted: previousCipher,
      set_at: new Date().toISOString(),
      set_by_user_id: userId,
    });
  }
  history = history.slice(0, ZIP_PASSWORD_HISTORY_MAX);

  const nextCipher = newPlain.length > 0 ? encryptSecret(newPlain) : "";

  // Two writes — `settings` is small enough that we don't need a
  // transaction for correctness; admin-driven rotation is rare and a
  // crash between the two writes only leaves history one step ahead
  // of the active value, which is recoverable.
  await updateSetting(ZIP_PASSWORD_KEY, nextCipher, userId);
  await updateSetting(
    ZIP_PASSWORD_HISTORY_KEY,
    JSON.stringify(history),
    userId
  );
}

