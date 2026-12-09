import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { createManualJob } from "@/lib/backup-jobs";

export async function POST(request: Request) {
  const session = await auth();
  if (!session || session.user.role !== "admin") {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const body = await request.json();
    const { serverId, serverIds } = body;

    const ids: number[] = serverIds || (serverId ? [serverId] : []);
    if (ids.length === 0) {
      return NextResponse.json(
        { error: "serverId or serverIds is required" },
        { status: 400 }
      );
    }

    const results: { jobId?: string; serverId: number; error?: string }[] = [];

    for (const sid of ids) {
      const result = await createManualJob(sid, {
        triggered_by: "manual_admin",
        triggered_by_user_id: parseInt(session.user.id),
      });

      if (result.success) {
        results.push({ jobId: result.jobId, serverId: sid });
      } else {
        results.push({ serverId: sid, error: result.error });
      }
    }

    return NextResponse.json({ jobs: results });
  } catch (err) {
    console.error("Manual backup trigger error:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
