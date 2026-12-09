import { NextResponse } from "next/server";
import { alertPrimaryConnectorOffline } from "@/lib/cron/alert-primary-offline";

export async function GET(request: Request) {
  const authHeader = request.headers.get("authorization");
  const cronSecret = process.env.CRON_SECRET;

  if (cronSecret && authHeader !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const result = await alertPrimaryConnectorOffline();
    return NextResponse.json(result);
  } catch (err) {
    console.error("Alert-primary-offline cron error:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
