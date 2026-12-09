import { NextResponse } from "next/server";
import { runBackupDailyReport } from "@/lib/cron/run-backup-daily-report";

export async function POST(request: Request) {
  const authHeader = request.headers.get("authorization");
  const cronSecret = process.env.CRON_SECRET;

  if (cronSecret && authHeader !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const result = await runBackupDailyReport();
    return NextResponse.json(result);
  } catch (err) {
    console.error("Daily report cron error:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
