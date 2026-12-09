import {
  authenticateCollector,
  collectorAuthErrorBody,
} from "@/lib/auth-tokens";
import { registerCollectorConnection, removeCollectorConnection } from "@/lib/sse";
import {
  markCollectorOfflineOnSseDisconnect,
  updateCollectorHeartbeat,
} from "@/lib/queries/collectors";
import { pool } from "@/lib/db";

/**
 * Phase 1 SSE event stream.
 *
 * Authentication is via `authenticateCollector` which bumps
 * `last_heartbeat_at` on connect. While the stream stays open, each
 * 30-second keepalive also refreshes `last_heartbeat_at` so SSE-only
 * connectors remain eligible for dispatcher fan-out without polling.
 * On disconnect, SSE-only rows (`connection_mode = 'sse'`) are marked
 * offline immediately; `both` mode keeps its poll-driven heartbeat.
 *
 * We also bump `last_sse_connected_at` on handshake for diagnostic
 * visibility and set `connection_mode` until a polling request flips it.
 *
 * Wire spec: `docs/db-backup/connectors/api-spec.md` §5.
 */
export async function GET(request: Request) {
  const auth = await authenticateCollector(request);
  if (!auth.ok) {
    // SSE clients usually reconnect on any non-200, but the structured
    // JSON body lets a debugging human (or a smarter connector) tell
    // INVALID_TOKEN apart from DEACTIVATED / REVOKED without parsing
    // through opaque text.
    return new Response(JSON.stringify(collectorAuthErrorBody(auth)), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  // Track the SSE handshake. `connection_mode` is set to 'sse'; the
  // polling routes flip it to 'both' / 'polling' the next time they
  // fire. Errors are non-fatal — the stream still works.
  pool
    .execute(
      `UPDATE collectors
          SET last_sse_connected_at = UTC_TIMESTAMP(),
              connection_mode = CASE
                                  WHEN connection_mode = 'polling' THEN 'both'
                                  ELSE 'sse'
                                END
        WHERE id = ?`,
      [auth.id]
    )
    .catch((err: unknown) =>
      console.error("[collector SSE] failed to update connection_mode:", err)
    );

  const serverTime = new Date().toISOString();
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      const writer = (event: string, data: string) => {
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${data}\n\n`));
        } catch {
          // Stream already closed — let the registry drop us.
        }
      };

      registerCollectorConnection(auth.collectorId, writer);

      // `connected` is the connector's signal that the JWT was
      // accepted and the stream is live. Includes `serverTime` so the
      // connector can sanity-check clock drift on first connect.
      try {
        controller.enqueue(
          encoder.encode(
            `event: connected\ndata: ${JSON.stringify({
              collectorId: auth.collectorId,
              serverTime,
            })}\n\n`
          )
        );
      } catch {
        // Already aborted — let the abort handler clean up.
      }

      // 30-second keepalive — comment frame for proxies plus a DB
      // heartbeat refresh so SSE-only connectors stay online.
      const keepAlive = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(`: keepalive\n\n`));
          updateCollectorHeartbeat(auth.collectorId).catch((err: unknown) => {
            console.error("[collector SSE] keepalive heartbeat failed:", err);
          });
        } catch {
          clearInterval(keepAlive);
        }
      }, 30000);

      request.signal.addEventListener("abort", () => {
        clearInterval(keepAlive);
        removeCollectorConnection(auth.collectorId);
        markCollectorOfflineOnSseDisconnect(auth.collectorId).catch(
          (err: unknown) => {
            console.error("[collector SSE] offline mark on disconnect failed:", err);
          }
        );
        try {
          controller.close();
        } catch {
          // Already closed
        }
      });
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
