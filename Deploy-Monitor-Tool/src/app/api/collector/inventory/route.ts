import { NextResponse } from "next/server";
import {
  authenticateCollector,
  collectorAuthErrorResponse,
} from "@/lib/auth-tokens";
import { syncConnectorInventory } from "@/lib/queries/connector-inventory";
import { collectorInventorySchema } from "@/lib/validators";

/**
 * `POST /api/collector/inventory` — daily sync of backups the connector
 * still holds locally after applying its 3-tier retention policy.
 */
export async function POST(request: Request) {
  const auth = await authenticateCollector(request);
  if (!auth.ok) {
    return collectorAuthErrorResponse(auth);
  }

  try {
    const body = await request.json();
    const parsed = collectorInventorySchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid payload" },
        { status: 400 }
      );
    }

    const { reportedAt, entries } = parsed.data;
    const result = await syncConnectorInventory(
      auth.id,
      new Date(reportedAt),
      entries.map((e) => ({
        backupId: e.backupId,
        serverId: e.serverId,
        fileSizeBytes: e.fileSizeBytes ?? null,
        retentionTier: e.retentionTier ?? null,
      }))
    );

    return NextResponse.json({
      ok: true,
      accepted: result.accepted,
      removed: result.removed,
      skipped: result.skipped,
    });
  } catch (err) {
    console.error("Collector /inventory error:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
