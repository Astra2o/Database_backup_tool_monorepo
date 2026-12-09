/**
 * In-memory SSE connection manager for collector event streams.
 *
 * Each connected collector holds an open `GET /api/collector/events` connection.
 * The dispatcher pushes events (e.g., BACKUP_READY) through this manager.
 *
 * NOTE: This is per-process — if the Next.js server restarts, collectors reconnect
 * automatically and the dispatcher re-sends pending events on its next tick.
 */

type SSEWriter = (event: string, data: string) => void;

interface CollectorConnection {
  collectorId: string;
  writer: SSEWriter;
  connectedAt: Date;
}

const connections = new Map<string, CollectorConnection>();

/**
 * Register a collector's SSE connection.
 */
export function registerCollectorConnection(
  collectorId: string,
  writer: SSEWriter
) {
  connections.set(collectorId, {
    collectorId,
    writer,
    connectedAt: new Date(),
  });
}

/**
 * Remove a collector's SSE connection (on disconnect).
 */
export function removeCollectorConnection(collectorId: string) {
  connections.delete(collectorId);
}

/**
 * Send an SSE event to a specific collector.
 * Returns true if the collector is connected and event was sent.
 */
export function sendToCollector(
  collectorId: string,
  event: string,
  data: Record<string, unknown>
): boolean {
  const conn = connections.get(collectorId);
  if (!conn) return false;
  try {
    conn.writer(event, JSON.stringify(data));
    return true;
  } catch {
    connections.delete(collectorId);
    import("@/lib/queries/collectors")
      .then(({ markCollectorOfflineOnSseDisconnect }) =>
        markCollectorOfflineOnSseDisconnect(collectorId)
      )
      .catch((err: unknown) => {
        console.error("[sse] offline mark after write failure:", err);
      });
    return false;
  }
}

/**
 * Phase 1 — broadcast a `BACKUP_REVOKED` event when a backup is
 * deleted from Monitool (TTL expired or operator force-delete) before
 * the connector picked it up. Connector drops it from its local queue
 * and removes any partial download.
 *
 * If the connector is offline this is a no-op (returns false) — the
 * row will simply stop showing up in the next `/pending-backups` call.
 *
 * `reason` is forwarded verbatim so the connector can decide how to
 * react ("expired" vs "force_delete" mainly affects logging).
 */
export function sendRevoked(
  collectorId: string,
  backupId: string,
  reason: "expired" | "force_delete" | "failed" = "expired"
): boolean {
  return sendToCollector(collectorId, "BACKUP_REVOKED", {
    backupId,
    reason,
  });
}

/**
 * Broadcast `BACKUP_REVOKED` to every currently-connected collector.
 * Used by the cleanup cron when a backup is hard-deleted — we don't
 * know which connectors had been notified, so blast it to all of
 * them and let any with a queue row drop it. Connectors that have
 * already confirmed will silently ignore the event.
 */
export function broadcastRevoked(
  backupId: string,
  reason: "expired" | "force_delete" | "failed" = "expired"
): number {
  let delivered = 0;
  for (const id of connections.keys()) {
    if (sendRevoked(id, backupId, reason)) delivered++;
  }
  return delivered;
}

/**
 * Check if a collector is connected via SSE.
 */
export function isCollectorConnected(collectorId: string): boolean {
  return connections.has(collectorId);
}

/**
 * Get count of connected collectors.
 */
export function getConnectedCollectorCount(): number {
  return connections.size;
}

/**
 * Get all connected collector IDs.
 */
export function getConnectedCollectorIds(): string[] {
  return Array.from(connections.keys());
}
