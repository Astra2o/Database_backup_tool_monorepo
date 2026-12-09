import jwt from "jsonwebtoken";
import { randomBytes } from "crypto";
import bcrypt from "bcryptjs";
import { NextResponse } from "next/server";

// ─── JWT helpers ──────────────────────────────────────────────────

function getAgentSecret(): string {
  const s = process.env.AGENT_JWT_SECRET;
  if (!s) throw new Error("AGENT_JWT_SECRET env is required");
  return s;
}

function getCollectorSecret(): string {
  const s = process.env.COLLECTOR_JWT_SECRET;
  if (!s) throw new Error("COLLECTOR_JWT_SECRET env is required");
  return s;
}

// Lifetime tokens — no `expiresIn`. Revocation is enforced at a
// higher level:
//   • Agent: outbound traffic is reactive (the dispatcher decides who
//     gets a `/api/v1/health` trigger). Deactivating / unlinking an
//     agent in the dashboard stops all backup work from happening even
//     though the JWT itself remains signature-valid.
//   • Collector: every authenticated request goes through
//     `authenticateCollector()`, which re-checks `is_active` and
//     `deleted_at` on the row. Admin actions surface as a 401 with a
//     structured `reason` (`DEACTIVATED` / `REVOKED`) on the very next
//     call.
export function signAgentToken(agentId: string): string {
  return jwt.sign({ sub: agentId, type: "agent" }, getAgentSecret());
}

export function signCollectorToken(collectorId: string): string {
  return jwt.sign(
    { sub: collectorId, type: "collector" },
    getCollectorSecret()
  );
}

export function verifyAgentToken(
  req: Request
): { sub: string; type: "agent" } | null {
  const authHeader = req.headers.get("authorization");
  if (!authHeader?.startsWith("Bearer ")) return null;
  const token = authHeader.slice(7);
  try {
    const payload = jwt.verify(token, getAgentSecret()) as {
      sub: string;
      type: string;
    };
    if (payload.type !== "agent") return null;
    return { sub: payload.sub, type: "agent" };
  } catch {
    return null;
  }
}

export function verifyCollectorToken(
  req: Request
): { sub: string; type: "collector" } | null {
  const authHeader = req.headers.get("authorization");
  if (!authHeader?.startsWith("Bearer ")) return null;
  const token = authHeader.slice(7);
  try {
    const payload = jwt.verify(token, getCollectorSecret()) as {
      sub: string;
      type: string;
    };
    if (payload.type !== "collector") return null;
    return { sub: payload.sub, type: "collector" };
  } catch {
    return null;
  }
}

/**
 * Why a collector auth attempt was rejected. Sent in the 401 body so
 * the connector GUI can show a state-specific error screen and decide
 * what to do next:
 *
 *  - `INVALID_TOKEN` — the bearer token is missing, malformed, expired,
 *    or its subject doesn't exist in the `collectors` table. Connector
 *    should treat this as a hard auth failure (likely needs a fresh
 *    activation key).
 *  - `DEACTIVATED` — the row exists but `is_active = 0`. An admin has
 *    paused this connector. The token is still valid. Connector should
 *    show a "Paused by admin — click Retry" screen and keep the token
 *    so the user can re-poll the same endpoint after they expect the
 *    admin has reactivated it.
 *  - `REVOKED` — the row is soft-deleted (`deleted_at IS NOT NULL`).
 *    Admin has removed this connector entirely. Connector should wipe
 *    its local token and prompt for a new activation key.
 */
export type CollectorAuthFailureReason =
  | "INVALID_TOKEN"
  | "DEACTIVATED"
  | "REVOKED";

export type CollectorAuthSuccess = {
  ok: true;
  /** Numeric `collectors.id` — use for FK joins like `backup_connector_downloads.collector_id`. */
  id: number;
  /** Collector UUID (`collectors.collector_id`) — what the JWT subject contains. */
  collectorId: string;
  machineName: string;
};

export type CollectorAuthFailure = {
  ok: false;
  reason: CollectorAuthFailureReason;
  /** Human-readable message safe to surface in the connector's error UI. */
  message: string;
};

export type CollectorAuthResult = CollectorAuthSuccess | CollectorAuthFailure;

/**
 * Verify the collector JWT, resolve it to a `collectors` row, classify
 * the outcome, AND (on success) bump `last_heartbeat_at`. This is the
 * canonical entry point for every Phase 1 connector endpoint — any
 * successful API call counts as proof-of-life so we no longer need a
 * dedicated `/heartbeat` (which is kept as a no-op for legacy clients).
 *
 * Returns a discriminated `{ ok: true, ... } | { ok: false, reason }`
 * result. Use `collectorAuthErrorResponse(result)` to convert a failure
 * into the structured 401 JSON body that the connector GUI parses to
 * pick the right error screen — see `CollectorAuthFailureReason`.
 */
export async function authenticateCollector(
  req: Request
): Promise<CollectorAuthResult> {
  const claims = verifyCollectorToken(req);
  if (!claims) {
    return {
      ok: false,
      reason: "INVALID_TOKEN",
      message:
        "Authentication token is missing, malformed, or expired. Re-register this collector with a new activation key.",
    };
  }

  // Lazy import to avoid a circular dependency: db → collectors query
  // → auth-tokens (this file) → db. We use the …IncludingDeleted
  // variant so soft-deleted rows surface as `REVOKED` instead of
  // collapsing into the `INVALID_TOKEN` bucket.
  const {
    getCollectorByCollectorIdIncludingDeleted,
    updateCollectorHeartbeat,
  } = await import("@/lib/queries/collectors");
  const row = await getCollectorByCollectorIdIncludingDeleted(claims.sub);

  if (!row) {
    return {
      ok: false,
      reason: "INVALID_TOKEN",
      message:
        "This collector is not known to the server. Re-register it with a new activation key.",
    };
  }

  if (row.deleted_at) {
    return {
      ok: false,
      reason: "REVOKED",
      message:
        "This collector has been removed by an administrator. Generate a new activation key from the Monitoring Tool and re-register.",
    };
  }

  if (!row.is_active) {
    return {
      ok: false,
      reason: "DEACTIVATED",
      message:
        "This collector has been deactivated by an administrator. Ask the admin to reactivate it, then click Retry.",
    };
  }

  // Fire-and-forget heartbeat bump — we don't want a slow heartbeat
  // update to gate the actual request. The query is a single PK-based
  // UPDATE so it almost never blocks anyway.
  updateCollectorHeartbeat(claims.sub).catch((err: unknown) => {
    console.error("[connector heartbeat] bump failed:", err);
  });

  return {
    ok: true,
    id: row.id,
    collectorId: row.collector_id,
    machineName: row.machine_name,
  };
}

/**
 * Convert a failed `authenticateCollector` result into the structured
 * 401 response that every collector endpoint returns. Body shape is
 * intentionally additive (still includes the legacy `error: "Unauthorized"`
 * key) so old connector binaries that only check the status code keep
 * working — new binaries look at `reason` to pick the right error UI.
 *
 * Use `collectorAuthErrorBody()` instead when you need the raw object
 * (e.g. SSE / file-download routes that must build their own Response).
 */
export function collectorAuthErrorResponse(
  failure: CollectorAuthFailure
): NextResponse {
  return NextResponse.json(collectorAuthErrorBody(failure), { status: 401 });
}

export function collectorAuthErrorBody(failure: CollectorAuthFailure) {
  return {
    error: "Unauthorized",
    reason: failure.reason,
    message: failure.message,
    serverTime: new Date().toISOString(),
  };
}

// ─── Activation keys ─────────────────────────────────────────────

/**
 * Generates a human-readable activation key like:
 *   AGENT-A1B2-C3D4-E5F6
 *   COL-A1B2-C3D4-E5F6
 */
export function generateActivationKey(
  prefix: "AGENT" | "COL"
): string {
  const segments = Array.from({ length: 3 }, () =>
    randomBytes(2).toString("hex").toUpperCase()
  );
  return `${prefix}-${segments.join("-")}`;
}

/**
 * Hash an activation key for storage (one-way).
 */
export async function hashActivationKey(key: string): Promise<string> {
  return bcrypt.hash(key, 10);
}

/**
 * Compare a plain activation key against its hash.
 */
export async function verifyActivationKey(
  key: string,
  hash: string
): Promise<boolean> {
  return bcrypt.compare(key, hash);
}

/**
 * Hash a JWT token for storage (allows revocation checks).
 */
export async function hashToken(token: string): Promise<string> {
  return bcrypt.hash(token, 10);
}
