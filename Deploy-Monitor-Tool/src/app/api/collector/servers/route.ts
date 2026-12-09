import { NextResponse } from "next/server";
import {
  authenticateCollector,
  collectorAuthErrorResponse,
} from "@/lib/auth-tokens";
import { getServerTableForCollector } from "@/lib/queries/backups";
import { getBackupSettings } from "@/lib/queries/settings";
import { getCollectorById } from "@/lib/queries/collectors";
import { policyFromCollectorRow } from "@/lib/retention/compute-retained-backups";

/**
 * `GET /api/collector/servers` — drives the connector's main GUI
 * table. Returns one row per active server with the connector's own
 * download history layered on top.
 *
 * **Cadence**: connector caches the response for `cacheTtlSeconds`
 * (default 24h) and re-fetches on TTL expiry, on app boot, on user
 * "Refresh" click, and on a force-refresh trigger (e.g. seeing an
 * unknown `serverId` in `/pending-backups`).
 *
 * Wire spec: `docs/db-backup/connectors/api-spec.md` §4.
 *
 * The heavy `getServerTableForCollector` join is acceptable here
 * because the call frequency is at most a few times per day per
 * connector. If we ever need to hit it harder we should add a
 * server-side Redis layer keyed on `collector_id` (see `phase-1.md`
 * §2.3 optimisation note).
 */
export async function GET(request: Request) {
  const auth = await authenticateCollector(request);
  if (!auth.ok) {
    return collectorAuthErrorResponse(auth);
  }

  try {
    const [rows, settings, collector] = await Promise.all([
      getServerTableForCollector(auth.id),
      getBackupSettings(),
      getCollectorById(auth.id),
    ]);

    const retentionPolicy = collector
      ? policyFromCollectorRow(collector)
      : { dailyDays: 7, weeklySundays: 4, yearlySlots: 12 as const };

    return NextResponse.json({
      serverTime: new Date().toISOString(),
      cacheTtlSeconds: settings.backup_collector_servers_cache_ttl_seconds,
      retentionPolicy: {
        dailyDays: retentionPolicy.dailyDays,
        weeklySundays: retentionPolicy.weeklySundays,
        yearlySlots: retentionPolicy.yearlySlots,
      },
      servers: rows.map((row) => {
        const lifetimeCount = Number(row.lifetime_count || 0);
        const succeeded30d = Number(row.succeeded_30d || 0);
        const backups30d = Number(row.backups_30d || 0);
        return {
          serverId: row.server_id,
          serverName: row.server_name,
          projectLabel: row.project_label,
          isActive: !!row.is_active,
          retentionDaysOverride: row.retention_days ?? null,
          engineSummary: row.engine_summary ?? "",
          lastBackup: row.last_backup_id
            ? {
                backupId: row.last_backup_id,
                createdAt: row.last_backup_created_at,
                fileSize: Number(row.last_backup_size || 0),
                status: row.last_backup_status,
                sha256: row.last_backup_sha256,
              }
            : null,
          thisConnector: {
            // Compare against the per-row ledger state — `downloaded`
            // means this connector has confirmed the *latest* backup.
            downloadedThisBackup:
              row.this_connector_last_state === "downloaded",
            downloadedAt: row.this_connector_last_dl_at,
            totalDownloadsAllTime: lifetimeCount,
            totalSizeBytesAllTime: Number(row.lifetime_bytes || 0),
          },
          stats: {
            backupsLast30Days: backups30d,
            successRateLast30Days:
              backups30d > 0 ? succeeded30d / backups30d : null,
            avgSizeBytes: row.avg_size_30d ? Number(row.avg_size_30d) : null,
          },
        };
      }),
    });
  } catch (err) {
    console.error("Collector /servers error:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
