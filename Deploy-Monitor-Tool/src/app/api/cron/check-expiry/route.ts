import { NextResponse } from "next/server";
import { runExpiryChecks } from "@/lib/cron/check-expiry";

export async function GET(request: Request) {
  const authHeader = request.headers.get("authorization");
  const cronSecret = process.env.CRON_SECRET;

  if (cronSecret && authHeader !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const result = await runExpiryChecks();
    return NextResponse.json(result);
  } catch (err) {
    console.error("Cron check-expiry error:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
