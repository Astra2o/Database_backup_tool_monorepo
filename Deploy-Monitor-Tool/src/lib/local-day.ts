/**
 * Server-local "day" window for backup date-bucketing.
 *
 * The whole backup subsystem schedules and triggers on *server local*
 * time — `run-backup-scheduler` builds `scheduled_for` via
 * `Date.setHours(...)` and the instrumentation ticks compare
 * `Date.getHours()` — but `scheduled_for` / `created_at` are persisted
 * in UTC (see `src/lib/db.ts`, which pins the pool + session to
 * `+00:00`).
 *
 * Bucketing reports by the UTC calendar date
 * (`new Date().toISOString().slice(0, 10)`) therefore drifts
 * off-by-one for any backup whose local time crosses the UTC date
 * boundary. Example in IST (UTC+5:30): a 00:00 local run is stored as
 * `18:30` of the *previous* UTC day, so the 17:00 daily report — which
 * used to compute "today" in UTC — looked at the wrong day and found
 * zero rows.
 *
 * This helper defines the day in *local* time and returns the matching
 * UTC instants, so callers can do a half-open range scan
 * (`scheduled_for >= start AND scheduled_for < end`) that lines up with
 * how the jobs were actually scheduled, regardless of the server's
 * timezone offset.
 */
export interface LocalDayWindow {
  /** Local calendar date, `YYYY-MM-DD` — used for `report_date`. */
  date: string;
  /** Inclusive start: local midnight as a UTC `YYYY-MM-DD HH:MM:SS` string. */
  startUtc: string;
  /** Exclusive end: next local midnight as a UTC `YYYY-MM-DD HH:MM:SS` string. */
  endUtc: string;
}

function toMysqlUtc(d: Date): string {
  return d.toISOString().slice(0, 19).replace("T", " ");
}

/**
 * Compute the server-local day window for `reference` (defaults to now).
 * The returned `startUtc` / `endUtc` are the UTC instants of local
 * midnight and the next local midnight, formatted for MySQL.
 */
export function getLocalDayWindow(reference: Date = new Date()): LocalDayWindow {
  const y = reference.getFullYear();
  const m = reference.getMonth();
  const d = reference.getDate();

  // `new Date(y, m, d, ...)` is interpreted in local time; the JS Date
  // constructor also normalises `d + 1` across month/year boundaries.
  const start = new Date(y, m, d, 0, 0, 0, 0);
  const end = new Date(y, m, d + 1, 0, 0, 0, 0);

  const date = `${y}-${String(m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;

  return {
    date,
    startUtc: toMysqlUtc(start),
    endUtc: toMysqlUtc(end),
  };
}

/** Local-day window for a specific `YYYY-MM-DD` calendar date. */
export function getLocalDayWindowForDate(date: string): LocalDayWindow {
  const [y, m, d] = date.split("-").map(Number);
  if (!y || !m || !d) {
    return getLocalDayWindow();
  }
  return getLocalDayWindow(new Date(y, m - 1, d));
}

/** Today's local calendar date as `YYYY-MM-DD`. */
export function getLocalTodayDate(): string {
  return getLocalDayWindow().date;
}
