import { auth } from "@/lib/auth";
import { getUnreadCount } from "@/lib/queries/notifications";
import { NextResponse } from "next/server";

export async function GET() {
  const session = await auth();
  if (!session) {
    return NextResponse.json({ count: 0 }, { status: 401 });
  }
  const count = await getUnreadCount();
  return NextResponse.json({ count });
}
