"use server";

import { auth } from "@/lib/auth";
import { markAsRead, markAllAsRead } from "@/lib/queries/notifications";
import { revalidatePath } from "next/cache";

export async function markNotificationReadAction(id: number) {
  const session = await auth();
  if (!session) return { error: "Unauthorized" };

  await markAsRead(id);
  revalidatePath("/notifications");
  return { success: true };
}

export async function markAllNotificationsReadAction() {
  const session = await auth();
  if (!session) return { error: "Unauthorized" };

  await markAllAsRead();
  revalidatePath("/notifications");
  return { success: true };
}
