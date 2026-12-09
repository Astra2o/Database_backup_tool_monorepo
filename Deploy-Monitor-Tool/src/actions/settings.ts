"use server";

import { auth } from "@/lib/auth";
import {
  getBackupZipPassword,
  setBackupZipPassword,
  updateSetting,
} from "@/lib/queries/settings";
import { revalidatePath } from "next/cache";

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
// Printable ASCII only, no whitespace — keeps the value safe to pass
// straight through to a zip CLI's `-P` argument inside the agent
// without quoting heroics.
const ZIP_PASSWORD_RE = /^[\x21-\x7E]+$/;
const ZIP_PASSWORD_MIN = 8;
const ZIP_PASSWORD_MAX = 128;

/**
 * Single-write entry point for the multi-tab settings form.
 *
 * Strategy: every field is optional in the payload. We only write the
 * keys the form actually submitted, and each one runs through a
 * dedicated validator. This means a future tab can add fields without
 * touching the existing tabs, and partial submits (e.g. from a
 * scripted client) don't accidentally clobber unrelated rows.
 */
export async function updateSettingsAction(formData: FormData) {
  const session = await auth();
  if (!session || session.user.role !== "admin") {
    return { error: "Unauthorized" };
  }

  const userId = parseInt(session.user.id);

  // Helpers -----------------------------------------------------------

  function get(key: string): string | null {
    const v = formData.get(key);
    return v === null ? null : String(v);
  }

  function asInt(
    raw: string | null,
    label: string,
    min: number,
    max?: number
  ): { ok: true; value: number } | { ok: false; error: string } {
    if (raw === null || raw.trim() === "") {
      return { ok: false, error: `${label} is required` };
    }
    const n = parseInt(raw, 10);
    if (Number.isNaN(n) || !Number.isFinite(n)) {
      return { ok: false, error: `${label} must be a number` };
    }
    if (n < min) {
      return { ok: false, error: `${label} must be >= ${min}` };
    }
    if (max !== undefined && n > max) {
      return { ok: false, error: `${label} must be <= ${max}` };
    }
    return { ok: true, value: n };
  }

  function asBool(raw: string | null): "1" | "0" {
    if (raw === "1" || raw === "true") return "1";
    return "0";
  }

  function asTime(
    raw: string | null,
    label: string
  ): { ok: true; value: string } | { ok: false; error: string } {
    if (!raw || !HHMM.test(raw.trim())) {
      return { ok: false, error: `${label} must be HH:MM (24-hour)` };
    }
    return { ok: true, value: raw.trim() };
  }

  // Collect all writes first; only flush to DB after every validation
  // passes so a single bad field can't leave settings half-applied.
  const writes: Array<[string, string]> = [];

  // ── General tab ────────────────────────────────────────────────

  const expiryDays = get("expiry_notification_days");
  if (expiryDays !== null) {
    if (!/^[\d,\s]+$/.test(expiryDays) || expiryDays.trim() === "") {
      return {
        error:
          "Notification days must be comma-separated numbers (e.g. 30,15,7)",
      };
    }
    writes.push(["expiry_notification_days", expiryDays.trim()]);
  }

  const expiryRecipients = get("notification_email_recipients");
  if (expiryRecipients !== null) {
    writes.push([
      "notification_email_recipients",
      expiryRecipients.trim(),
    ]);
  }

  // ── Backup Schedule tab ────────────────────────────────────────

  const scheduleTime = get("backup_schedule_time");
  if (scheduleTime !== null) {
    const r = asTime(scheduleTime, "Schedule time");
    if (!r.ok) return { error: r.error };
    writes.push(["backup_schedule_time", r.value]);
  }

  const windowMinutes = get("backup_window_minutes");
  if (windowMinutes !== null) {
    // Phase E — semantically this is now a uniform random JITTER window,
    // not a linear stagger. The minimum of 1 maps to a 0-60s broadcast
    // burst; the maximum is still the legacy 24h ceiling.
    const r = asInt(windowMinutes, "Broadcast jitter window", 1, 24 * 60);
    if (!r.ok) return { error: r.error };
    writes.push(["backup_window_minutes", String(r.value)]);
  }

  const maxConcurrent = get("backup_max_concurrent");
  if (maxConcurrent !== null) {
    const r = asInt(maxConcurrent, "Max concurrent jobs", 1, 1000);
    if (!r.ok) return { error: r.error };
    writes.push(["backup_max_concurrent", String(r.value)]);
  }

  // Phase E — sliding-window cap on simultaneous backup uploads from
  // agents to Monitool. The upload-permit dispatcher reads this on
  // every tick.
  const uploadMaxConcurrent = get("backup_upload_max_concurrent");
  if (uploadMaxConcurrent !== null) {
    const r = asInt(
      uploadMaxConcurrent,
      "Max concurrent uploads",
      1,
      1000
    );
    if (!r.ok) return { error: r.error };
    writes.push(["backup_upload_max_concurrent", String(r.value)]);
  }

  // ── Backup Pipeline tab ────────────────────────────────────────

  const chunkSize = get("backup_chunk_size_bytes");
  if (chunkSize !== null) {
    const r = asInt(chunkSize, "Chunk size", 1024, 1024 * 1024 * 1024);
    if (!r.ok) return { error: r.error };
    writes.push(["backup_chunk_size_bytes", String(r.value)]);
  }

  const failoverTimeout = get("backup_failover_timeout_minutes");
  if (failoverTimeout !== null) {
    const r = asInt(failoverTimeout, "Failover timeout", 1, 24 * 60);
    if (!r.ok) return { error: r.error };
    writes.push(["backup_failover_timeout_minutes", String(r.value)]);
  }

  const offlineThreshold = get(
    "backup_collector_offline_threshold_seconds"
  );
  if (offlineThreshold !== null) {
    const r = asInt(offlineThreshold, "Collector offline threshold", 10);
    if (!r.ok) return { error: r.error };
    writes.push([
      "backup_collector_offline_threshold_seconds",
      String(r.value),
    ]);
  }

  const maxCollectors = get("backup_max_collectors");
  if (maxCollectors !== null) {
    const r = asInt(maxCollectors, "Maximum collectors", 1, 100);
    if (!r.ok) return { error: r.error };
    writes.push(["backup_max_collectors", String(r.value)]);
  }

  const tempDir = get("backup_temp_dir");
  if (tempDir !== null) {
    const trimmed = tempDir.trim();
    if (!trimmed) {
      return { error: "Temp directory cannot be empty" };
    }
    writes.push(["backup_temp_dir", trimmed]);
  }

  // ── Backup Alerts tab ──────────────────────────────────────────

  const alertRecipients = get("backup_alert_recipients");
  if (alertRecipients !== null) {
    writes.push(["backup_alert_recipients", alertRecipients.trim()]);
  }

  for (const key of [
    "backup_alert_on_job_failure",
    "backup_alert_on_partial",
    "backup_alert_on_delivery_failure",
    "backup_send_daily_report",
    "backup_send_completion_summary",
  ] as const) {
    const v = get(key);
    if (v !== null) writes.push([key, asBool(v)]);
  }

  const reportTime = get("backup_daily_report_time");
  if (reportTime !== null) {
    const r = asTime(reportTime, "Daily report time");
    if (!r.ok) return { error: r.error };
    writes.push(["backup_daily_report_time", r.value]);
  }

  const completionFallbackTime = get("backup_completion_summary_fallback_time");
  if (completionFallbackTime !== null) {
    const r = asTime(completionFallbackTime, "Completion summary fallback time");
    if (!r.ok) return { error: r.error };
    writes.push(["backup_completion_summary_fallback_time", r.value]);
  }

  // ── Backup Security tab ────────────────────────────────────────
  //
  // Handled outside the generic `writes` loop because rotating into
  // history is a custom multi-row operation (see
  // `setBackupZipPassword`). We resolve the next plaintext value here
  // so a validation failure aborts the whole submit before any of
  // the `writes` above are flushed.
  let nextZipPassword: string | null = null; // null = leave untouched
  const zipPasswordRaw = get("backup_zip_password");
  if (zipPasswordRaw !== null) {
    const trimmed = zipPasswordRaw.trim();
    if (trimmed.length === 0) {
      // Empty submit = explicitly disable encryption. Still rotates
      // the previous active password into history.
      nextZipPassword = "";
    } else {
      if (
        trimmed.length < ZIP_PASSWORD_MIN ||
        trimmed.length > ZIP_PASSWORD_MAX
      ) {
        return {
          error: `Backup zip password must be between ${ZIP_PASSWORD_MIN} and ${ZIP_PASSWORD_MAX} characters`,
        };
      }
      if (!ZIP_PASSWORD_RE.test(trimmed)) {
        return {
          error:
            "Backup zip password must use printable ASCII characters only (no spaces or control characters)",
        };
      }
      // Skip the no-op case — re-submitting the same value shouldn't
      // pollute history with a duplicate "set_at" entry.
      const current = await getBackupZipPassword();
      if (current !== trimmed) {
        nextZipPassword = trimmed;
      }
    }
  }

  if (writes.length === 0 && nextZipPassword === null) {
    return { success: true };
  }

  try {
    for (const [k, v] of writes) {
      await updateSetting(k, v, userId);
    }
    if (nextZipPassword !== null) {
      await setBackupZipPassword(nextZipPassword, userId);
    }
    revalidatePath("/settings");
    return { success: true };
  } catch {
    return { error: "Failed to update settings" };
  }
}
