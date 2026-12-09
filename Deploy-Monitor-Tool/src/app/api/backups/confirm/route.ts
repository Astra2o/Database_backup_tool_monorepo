import { NextResponse } from "next/server";
import {
  authenticateCollector,
  collectorAuthErrorResponse,
} from "@/lib/auth-tokens";
import {
  getBackupByBackupId,
  refreshBackupDistributionStatus,
} from "@/lib/queries/backups";
import {
  upsertDownloaded,
  markFailed,
} from "@/lib/queries/backup-connector-downloads";

/**
 * `POST /api/backups/confirm` — connector's idempotent
 * acknowledgement that it has fully downloaded and (where possible)
 * SHA-verified a backup.
 *
 * Phase 1 rewrite:
 *
 *  1. UPSERT the per-connector ledger row to `downloaded`.
 *  2. Recompute `download_count` from the ledger (single source of
 *     truth) — a network-blink retry resolves to the same final
 *     state, never double-counts.
 *  3. If `download_count >= required_download_count`, flip the
 *     backup row to `fully_distributed`. The cleanup cron picks it
 *     up from there and deletes the temp file.
 *
 * SHA-256 verification: if the connector provides `sha256` we
 * compare against the stored hash. On mismatch we mark the ledger
 * row `failed` and return 422 — the dispatcher will re-notify on
 * its next tick. Old connectors that don't send `sha256` get a
 * legacy fast-path: we trust the bytes and just record the confirm
 * (matches the old single-collector behaviour).
 *
 * Wire spec: `docs/db-backup/connectors/api-spec.md` §7.
 */
export async function POST(request: Request) {
  const auth = await authenticateCollector(request);
  if (!auth.ok) {
    return collectorAuthErrorResponse(auth);
  }

  try {
    const body = await request.json().catch(() => ({}));
    const backupId: string | undefined = body?.backupId;
    const sha256: string | undefined = body?.sha256;
    const bytesDownloaded: number | undefined =
      body?.bytesDownloaded != null ? Number(body.bytesDownloaded) : undefined;

    if (!backupId) {
      return NextResponse.json(
        { error: "backupId is required" },
        { status: 400 }
      );
    }

    const backup = await getBackupByBackupId(backupId);
    if (!backup) {
      return NextResponse.json({ error: "Backup not found" }, { status: 404 });
    }

    // SHA-256 mismatch is treated as a hard failure — we record it on
    // the ledger so admins can see which connector reported corruption
    // and so the dispatcher's next tick re-notifies the same connector
    // (the ledger flips back to `notified` once the dispatcher's stale
    // sweep + re-fan-out runs).
    let shaVerified: 0 | 1 | null = null;
    if (sha256 != null && backup.sha256) {
      const matches = sha256.toLowerCase() === backup.sha256.toLowerCase();
      shaVerified = matches ? 1 : 0;
      if (!matches) {
        await markFailed(
          backup.id,
          auth.id,
          `SHA-256 mismatch (expected ${backup.sha256}, got ${sha256})`
        );
        return NextResponse.json(
          {
            error: "SHA-256 mismatch",
            expected: backup.sha256,
            got: sha256,
          },
          { status: 422 }
        );
      }
    }

    // Record the successful download in the ledger.
    await upsertDownloaded(
      backup.id,
      auth.id,
      bytesDownloaded != null && Number.isFinite(bytesDownloaded)
        ? bytesDownloaded
        : null,
      shaVerified
    );

    // Recompute the count + re-evaluate the status threshold. This
    // does NOT delete the temp file — the cleanup cron handles that
    // out-of-band so the connector's HTTP call returns fast.
    const result = await refreshBackupDistributionStatus(backup.id);

    return NextResponse.json({
      ok: true,
      fullyDistributed: result.fullyDistributed,
      downloadCount: result.downloadCount,
      requiredDownloadCount: result.requiredDownloadCount,
    });
  } catch (err) {
    console.error("Backup confirm error:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
