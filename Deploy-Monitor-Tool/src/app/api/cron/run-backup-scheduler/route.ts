import { NextResponse } from "next/server";
import { runBackupScheduler } from "@/lib/cron/run-backup-scheduler";

export async function POST(request: Request) {
  const authHeader = request.headers.get("authorization");
  const cronSecret = process.env.CRON_SECRET;

  if (cronSecret && authHeader !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const result = await runBackupScheduler();
    return NextResponse.json(result);
  } catch (err) {
    console.error("Backup scheduler cron error:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
