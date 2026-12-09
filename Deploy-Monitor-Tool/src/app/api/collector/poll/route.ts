import { NextResponse } from "next/server";
import {
  authenticateCollector,
  collectorAuthErrorResponse,
} from "@/lib/auth-tokens";
import {
  getPendingSummaryForCollector,
  countSystemWideUnderDistributed,
} from "@/lib/queries/backups";
import {
  countDownloadingForCollector,
  countDownloadedTodayForCollector,
  countFailedTodayForCollector,
} from "@/lib/queries/backup-connector-downloads";
import { getBackupSettings } from "@/lib/queries/settings";
import { pool } from "@/lib/db";

/**
 * `GET /api/collector/poll` — the cheap every-2-minute heartbeat-cum-summary.
 *
 * Wire spec: `docs/db-backup/connectors/api-spec.md` §2.
 *
 * Returns:
 *   - small counters block (5 fields) so the connector GUI badge can update
 *   - `pendingHash` = SHA-1 of the sorted backup-id list still owed to this
 *     connector — stable while the set is unchanged
 *   - `lastChangeAt` = most recent server-side change to the pending set
 *   - `hasChanges` = `true` when (a) caller passed `?since=` older than
 *     `lastChangeAt`, (b) caller omitted `since`, or (c) we couldn't compute
 *     a hash. Connector uses this as the "should I fetch full list?" signal.
 *
 * Heartbeat side effect happens inside `authenticateCollector`. We also
 * flip `connection_mode` so the dashboard can tell when a connector is
 * polling-only vs running both channels.
 */
export async function GET(request: Request) {
  const auth = await authenticateCollector(request);
  if (!auth.ok) {
    return collectorAuthErrorResponse(auth);
  }

  try {
    const settings = await getBackupSettings();
    const maxAgeHours = settings.backup_pending_backup_max_age_hours;

    const url = new URL(request.url);
    const sinceParam = url.searchParams.get("since");
    const since = sinceParam ? new Date(sinceParam) : null;

    // Diagnostic-only update so the collectors admin page can see who's
    // polling. Fire-and-forget; safe to fail silently.
    pool
      .execute(
        `UPDATE collectors
            SET connection_mode = CASE
                                    WHEN connection_mode = 'sse' THEN 'both'
                                    WHEN connection_mode IS NULL OR connection_mode = 'both' THEN 'both'
                                    ELSE 'polling'
                                  END
          WHERE id = ?`,
        [auth.id]
      )
      .catch(() => {});

    const summary = await getPendingSummaryForCollector({
      collectorId: auth.id,
      maxAgeHours,
    });

    const [downloading, downloadedToday, failedToday, underDistributed] =
      await Promise.all([
        countDownloadingForCollector(auth.id),
        countDownloadedTodayForCollector(auth.id),
        countFailedTodayForCollector(auth.id),
        countSystemWideUnderDistributed(),
      ]);

    // `hasChanges` is the connector's gate for fetching the full list.
    // Without a baseline (`?since=` omitted) we conservatively return
    // `true` on first call so the connector seeds its local cache.
    const hasChanges = (() => {
      if (!summary.lastChangeAt) {
        // Nothing pending at all — the hash is "" and the connector has
        // already-seen-all state. `false` keeps the next poll from
        // hammering `/pending-backups` for an empty list.
        return false;
      }
      if (!since) return true;
      return since.getTime() < new Date(summary.lastChangeAt).getTime();
    })();

    const payload = {
      serverTime: new Date().toISOString(),
      pollIntervalSeconds:
        settings.backup_collector_polling_interval_seconds,
      summary: {
        pendingDownload: summary.pendingCount,
        currentlyDownloading: downloading,
        downloadedToday,
        failedToday,
        underDistributedSystemWide: underDistributed,
      },
      pendingHash: summary.pendingHash,
      lastChangeAt: summary.lastChangeAt
        ? new Date(summary.lastChangeAt).toISOString()
        : null,
      hasChanges,
    };

    // Diagnostic log — useful while connectors are being integrated.
    // `auth.machineName` makes multi-connector traces easy to grep.
    console.log(
      `[Connector /poll] ${auth.machineName} (${auth.collectorId.slice(0, 8)}) ` +
        `since=${sinceParam ?? "-"} → ${JSON.stringify(payload)}`
    );

    return NextResponse.json(payload);
  } catch (err) {
    console.error("Collector /poll error:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
