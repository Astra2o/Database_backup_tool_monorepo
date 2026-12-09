import { NextResponse } from "next/server";
import {
  authenticateCollector,
  collectorAuthErrorResponse,
} from "@/lib/auth-tokens";
import { getLastBackupPerServer } from "@/lib/queries/backups";

export async function GET(request: Request) {
  // Migrated from `verifyCollectorToken` to the full auth check so
  // deactivated / soft-deleted collectors stop receiving the global
  // last-backup snapshot. Connector still gets a structured 401 body
  // and can react via the same error UI as the other endpoints.
  const auth = await authenticateCollector(request);
  if (!auth.ok) {
    return collectorAuthErrorResponse(auth);
  }

  try {
    const rows = await getLastBackupPerServer();
    return NextResponse.json(rows);
  } catch (err) {
    console.error("Collector servers/last-backup error:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
