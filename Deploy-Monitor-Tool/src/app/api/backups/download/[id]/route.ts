import { NextResponse } from "next/server";
import {
  authenticateCollector,
  collectorAuthErrorBody,
} from "@/lib/auth-tokens";
import { getBackupByBackupId } from "@/lib/queries/backups";
import {
  upsertDownloading,
  getLedgerState,
  revertDownloadingToNotified,
} from "@/lib/queries/backup-connector-downloads";
import { getBackupFilePath } from "@/lib/storage";
import { acquireDownloadSlot } from "@/lib/download-concurrency";
import { createReadStream, statSync } from "fs";
import type { ReadStream } from "fs";

/**
 * Bridge a Node `fs.ReadStream` to a Web `ReadableStream` while honoring
 * a request `AbortSignal` AND TCP backpressure. Using `Readable.toWeb()`
 * here is unsafe: when the client disconnects mid-download, Next closes
 * the underlying controller but the file stream keeps emitting `'data'`,
 * and the bridge then calls `controller.enqueue()` on a closed
 * controller — surfacing as `TypeError: Invalid state: Controller is
 * already closed` and crashing the route as an uncaught exception.
 *
 * Backpressure: `.on("data")` puts the Node stream into flowing mode,
 * which would otherwise read the entire file into the controller's
 * internal queue regardless of how slowly the HTTP consumer drains
 * the response. To keep RAM bounded on slow clients we:
 *
 *   - Start the Node stream paused.
 *   - Pause it again any time `controller.desiredSize` falls to 0 or
 *     below (the queue is full).
 *   - Resume it from the ReadableStream's `pull()` callback, which the
 *     consumer triggers when it has room for more bytes.
 *
 * Combined with `highWaterMark: 4` on the ReadableStream, the in-memory
 * queue per request is capped at ~256 KB (4 × 64 KB ReadStream chunks),
 * regardless of file size or client speed.
 *
 * `onSettle` fires exactly once when the stream terminates — with
 * `completed=true` on clean end-of-file, or `completed=false` on
 * client disconnect / abort signal / internal error / consumer
 * `cancel()`. The download route uses this single hook to (a) always
 * release the concurrency-cap semaphore slot and (b) conditionally
 * revert the per-connector ledger row when the transfer didn't
 * finish, so a different connector can pick up the backup without
 * waiting for the 5-minute stale sweep.
 */
function fileStreamToWeb(
  nodeStream: ReadStream,
  signal: AbortSignal,
  onSettle?: (completed: boolean) => void
): ReadableStream<Uint8Array> {
  let settled = false;
  let cancelled = false;

  const settle = (completed: boolean) => {
    if (settled) return;
    settled = true;
    if (!onSettle) return;
    try {
      onSettle(completed);
    } catch (err) {
      console.error("[backup download] onSettle handler threw:", err);
    }
  };

  const cleanup = () => {
    if (cancelled) return;
    cancelled = true;
    if (!nodeStream.destroyed) {
      nodeStream.destroy();
    }
    settle(false);
  };

  if (signal.aborted) {
    cleanup();
  } else {
    signal.addEventListener("abort", cleanup, { once: true });
  }

  // Start paused — `pull()` is what resumes us. This guarantees the
  // controller's `desiredSize` is sampled before any bytes leave the
  // disk.
  nodeStream.pause();

  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        nodeStream.on("data", (chunk) => {
          if (cancelled) return;
          const buf =
            typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
          try {
            controller.enqueue(new Uint8Array(buf));
          } catch {
            cleanup();
            return;
          }
          // Backpressure — pause the disk read when the consumer queue
          // is full. `pull()` will resume us.
          if ((controller.desiredSize ?? 0) <= 0) {
            nodeStream.pause();
          }
        });

        nodeStream.on("end", () => {
          if (cancelled) return;
          try {
            controller.close();
          } catch {
            // Already closed — nothing to do.
          }
          settle(true);
        });

        nodeStream.on("error", (err) => {
          if (cancelled) return;
          try {
            controller.error(err);
          } catch {
            // Already closed/errored — nothing to do.
          }
          cleanup();
        });
      },
      pull() {
        if (cancelled) return;
        if (nodeStream.isPaused()) {
          nodeStream.resume();
        }
      },
      cancel() {
        cleanup();
      },
    },
    // ~4 ReadStream chunks (~256 KB) per active download — bounds RAM
    // even when 10 connectors are pulling 1 GB backups in parallel.
    { highWaterMark: 4 }
  );
}

/**
 * `GET /api/backups/download/{backupId}` — Range-supported streamed
 * download of a backup zip.
 *
 * Phase 1 changes:
 *
 *  - Auth via `authenticateCollector` (bumps `last_heartbeat_at`).
 *  - On request entry, UPSERTs a `downloading` ledger row for this
 *    connector. This is what removes the backup from this
 *    connector's `/pending-backups` response while the GET is in
 *    flight — preventing a duplicate-download storm when SSE and
 *    polling both fire.
 *  - 409 if this connector has already confirmed the same backup
 *    (`state='downloaded'`). The connector should skip and
 *    optionally re-call `/confirm` if its local state was lost.
 *  - 410 once the file is gone (`temp_deleted_at IS NOT NULL` or
 *    status terminal). The connector should drop the row from its
 *    queue — a `BACKUP_REVOKED` will follow over SSE.
 *  - Adds `SHA256-Digest` + `ETag` response headers so the
 *    connector can sanity-check before the full body lands.
 *
 * Wire spec: `docs/db-backup/connectors/api-spec.md` §6.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await authenticateCollector(request);
  if (!auth.ok) {
    return new Response(JSON.stringify(collectorAuthErrorBody(auth)), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  // Slot release handle — declared at top scope so the outer `catch`
  // can release it if anything between acquire and stream-wired blows
  // up. The wrapped release inside `acquireDownloadSlot` is
  // idempotent, so calling it from the catch AFTER `onSettle` already
  // released is a safe no-op.
  let releaseSlot: (() => void) | null = null;

  try {
    const { id: backupId } = await params;
    const backup = await getBackupByBackupId(backupId);
    if (!backup) {
      return NextResponse.json({ error: "Backup not found" }, { status: 404 });
    }

    // Per-connector terminal check: don't let a connector double-download
    // something it already confirmed.
    const ledgerState = await getLedgerState(backup.id, auth.id);
    if (ledgerState === "downloaded") {
      return NextResponse.json(
        { error: "Already downloaded by this connector" },
        { status: 409 }
      );
    }

    // Backup-row terminal checks: temp file gone or status no longer
    // distributable.
    const gone =
      backup.temp_deleted_at != null ||
      backup.status === "expired" ||
      backup.status === "failed";
    if (gone) {
      return NextResponse.json(
        { error: "Backup expired/deleted" },
        { status: 410 }
      );
    }

    // Flip the ledger to `downloading`. This is the side effect that
    // removes the row from `/pending-backups` for the duration of the
    // GET.
    await upsertDownloading(backup.id, auth.id);

    const filePath = await getBackupFilePath(backupId);
    let stat;
    try {
      stat = statSync(filePath);
    } catch {
      // File missing on disk while the DB row says it shouldn't be —
      // we already passed the temp_deleted_at check, so this is a
      // real corruption. Return 410 so the connector revokes the row
      // and the cleanup cron picks it up later.
      return NextResponse.json(
        { error: "Backup file missing on server" },
        { status: 410 }
      );
    }

    const integrityHeaders: Record<string, string> = {
      "Accept-Ranges": "bytes",
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${backup.file_name}"`,
      ETag: `"${backup.backup_id}-${stat.size}"`,
    };
    if (backup.sha256) {
      // Match the connector spec — header name carries the hex digest
      // of the full file so the client can verify without an extra
      // round-trip.
      integrityHeaders["SHA256-Digest"] = backup.sha256;
    }

    // Concurrency cap — acquired after the cheap auth/ledger checks so
    // a flood of 401s / 409s can't park behind a saturated download
    // slot pool. Acquiring may block if `BACKUP_DOWNLOAD_MAX_CONCURRENT`
    // (default 12) is already in flight; the request waits its turn
    // in a FIFO queue rather than blowing past the RAM/FD budget.
    releaseSlot = await acquireDownloadSlot();

    // Single settle handler — wired into `fileStreamToWeb` and fires
    // exactly once when the stream terminates (success or abort).
    // Always release the concurrency slot. On abort/error, also revert
    // the `downloading` ledger row so the next dispatcher tick (≤30s)
    // re-offers this backup to another online connector — layer 1 of
    // the 3-layer offline-release defense. The revert is guarded by
    // `state = 'downloading'` so it's a no-op if `/confirm` already
    // advanced the row.
    const acquiredSlot = releaseSlot;
    const onSettle = (completed: boolean) => {
      acquiredSlot();
      if (!completed) {
        revertDownloadingToNotified(backup.id, auth.id).catch((err) =>
          console.error(
            `[backup download] revert-on-abort failed (backup ${backup.id} → collector ${auth.id}):`,
            err
          )
        );
      }
    };

    const range = request.headers.get("range");
    if (range) {
      const parts = range.replace(/bytes=/, "").split("-");
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? parseInt(parts[1], 10) : stat.size - 1;

      if (
        isNaN(start) ||
        start < 0 ||
        start >= stat.size ||
        end < start ||
        end >= stat.size
      ) {
        // Return early — release the slot we just acquired, and skip
        // the ledger revert (the row should stay `downloading` because
        // the connector almost certainly retries with a valid range).
        acquiredSlot();
        return new Response(null, {
          status: 416,
          headers: { "Content-Range": `bytes */${stat.size}` },
        });
      }

      const chunkSize = end - start + 1;
      const nodeStream = createReadStream(filePath, { start, end });
      const webStream = fileStreamToWeb(
        nodeStream,
        request.signal,
        onSettle
      );

      return new Response(webStream, {
        status: 206,
        headers: {
          ...integrityHeaders,
          "Content-Range": `bytes ${start}-${end}/${stat.size}`,
          "Content-Length": String(chunkSize),
        },
      });
    }

    const nodeStream = createReadStream(filePath);
    const webStream = fileStreamToWeb(nodeStream, request.signal, onSettle);

    return new Response(webStream, {
      headers: {
        ...integrityHeaders,
        "Content-Length": String(stat.size),
      },
    });
  } catch (err) {
    // If we acquired a slot but never managed to wire it into a
    // returned stream (sync error between acquire and return),
    // release it here so we don't leak a slot per failure. The
    // release is idempotent — if `onSettle` already fired it, this
    // is a safe no-op.
    if (releaseSlot) {
      try {
        releaseSlot();
      } catch {
        // ignore
      }
    }
    console.error("Backup download error:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
