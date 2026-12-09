import { NextResponse } from "next/server";
import {
  authenticateCollector,
  collectorAuthErrorResponse,
} from "@/lib/auth-tokens";

/**
 * **Deprecated in Phase 1** — kept as a backwards-compatible no-op
 * for old connector binaries that still send periodic heartbeats.
 *
 * The new connector model bumps `last_heartbeat_at` automatically on
 * any authenticated request (via `authenticateCollector`), so calling
 * this route does nothing the next `/poll` wouldn't already do. New
 * connectors should stop calling it.
 *
 * Wire spec: `docs/db-backup/connectors/api-spec.md` "Old endpoint
 * kept for backwards compat".
 */
export async function POST(request: Request) {
  const auth = await authenticateCollector(request);
  if (!auth.ok) {
    return collectorAuthErrorResponse(auth);
  }
  // `authenticateCollector` already fired the heartbeat bump.
  return NextResponse.json({ ok: true });
}
