import { NextResponse } from "next/server";
import { runSiteChecks } from "@/lib/cron/check-sites";

export async function GET(request: Request) {
  const authHeader = request.headers.get("authorization");
  const cronSecret = process.env.CRON_SECRET;

  if (cronSecret && authHeader !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const result = await runSiteChecks();
    return NextResponse.json(result);
  } catch (err) {
    console.error("Check-sites cron error:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
