import { NextResponse } from "next/server";
import {
  authenticateCollector,
  collectorAuthErrorResponse,
} from "@/lib/auth-tokens";
import { createManualJob } from "@/lib/backup-jobs";

export async function POST(request: Request) {
  // Migrated from the bare `verifyCollectorToken` check so deactivated
  // / soft-deleted collectors can no longer poke the manual-trigger
  // path. `authenticateCollector` also gives us the collector's
  // numeric `id` directly, removing the extra DB lookup that used to
  // sit here.
  const auth = await authenticateCollector(request);
  if (!auth.ok) {
    return collectorAuthErrorResponse(auth);
  }

  try {
    const body = await request.json();
    const { serverId } = body;

    if (!serverId) {
      return NextResponse.json(
        { error: "serverId is required" },
        { status: 400 }
      );
    }

    const result = await createManualJob(serverId, {
      triggered_by: "manual_collector",
      triggered_by_collector_id: auth.id,
    });

    if (!result.success) {
      const statusCode = result.error.includes("already exists") ? 409 : 400;
      return NextResponse.json(
        { error: result.error, existingJobId: "existingJobId" in result ? result.existingJobId : undefined },
        { status: statusCode }
      );
    }

    return NextResponse.json({ jobId: result.jobId });
  } catch (err) {
    console.error("Collector request-backup error:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
