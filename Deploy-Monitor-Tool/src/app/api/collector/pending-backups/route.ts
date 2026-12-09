import { NextResponse } from "next/server";
import {
  authenticateCollector,
  collectorAuthErrorResponse,
} from "@/lib/auth-tokens";
import {
  getPendingBackupsForCollector,
  getPendingSummaryForCollector,
} from "@/lib/queries/backups";
import { upsertNotified } from "@/lib/queries/backup-connector-downloads";
import { getBackupSettings } from "@/lib/queries/settings";

/**
 * `GET /api/collector/pending-backups` — the authoritative list of
 * backups still owed to this connector.
 *
 * Called when `/poll` indicates a change (or on app boot). Safe to
 * call at any time — idempotent and stateless beyond the ledger
 * upsert side-effect documented below.
 *
 * Wire spec: `docs/db-backup/connectors/api-spec.md` §3.
 *
 * **Side effect**: for every row in the response we UPSERT a
 * `notified` ledger entry for this connector so subsequent polls /
 * SSE / dispatcher ticks can see "this connector has been told about
 * backup X". The upsert is a no-op for rows that already exist in
 * `downloading` / `downloaded` state.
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
    const limit = Number(url.searchParams.get("limit") || "100");

    const [rows, summary] = await Promise.all([
      getPendingBackupsForCollector({
        collectorId: auth.id,
        maxAgeHours,
        limit,
      }),
      getPendingSummaryForCollector({
        collectorId: auth.id,
        maxAgeHours,
      }),
    ]);

    // Fan-out side effect — register that we told this connector about
    // each of these backups. Errors per-row are non-fatal; the worst
    // case is the next poll re-attempts the upsert.
    await Promise.all(
      rows.map((row) =>
        upsertNotified(row.id, auth.id).catch((err) =>
          console.error(
            `[collector pending-backups] upsert notified failed (backup ${row.id} → collector ${auth.id}):`,
            err
          )
        )
      )
    );

    const payload = {
      serverTime: new Date().toISOString(),
      totalPending: summary.pendingCount,
      pendingHash: summary.pendingHash,
      backups: rows.map((row) => ({
        backupId: row.backup_id,
        serverId: row.server_id,
        serverName: row.server_name ?? null,
        projectLabel: row.project_label ?? null,
        fileName: row.file_name,
        fileSize: Number(row.file_size),
        sha256: row.sha256,
        createdAt: row.created_at,
        ageSeconds: Math.max(
          0,
          Math.floor((Date.now() - new Date(row.created_at).getTime()) / 1000)
        ),
        downloadCount: Number(row.download_count),
        requiredDownloadCount: Number(row.required_download_count),
        ledgerState: row.ledger_state ?? "notified",
        attempts: Number(row.attempts ?? 0),
        // Phase 1 ships a single global priority — per-server overrides
        // are deferred (see `phase-1.md` §"Non-goals"). The column is
        // returned as 'normal' so the connector's queue-order code
        // doesn't need to special-case missing values.
        priority: row.priority_label,
      })),
    };

    console.log(
      `[Connector /pending-backups] ${auth.machineName} (${auth.collectorId.slice(0, 8)}) ` +
        `returning ${payload.backups.length}/${payload.totalPending} → ${JSON.stringify(payload)}`
    );

    return NextResponse.json(payload);
  } catch (err) {
    console.error("Collector /pending-backups error:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
