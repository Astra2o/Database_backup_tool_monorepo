"use server";

import { auth } from "@/lib/auth";
import {
  createMonitoredSite,
  updateMonitoredSite,
  deleteMonitoredSite,
  createMonitorEmail,
  deleteMonitorEmail,
} from "@/lib/queries/monitoring";
import { revalidatePath } from "next/cache";
import { z } from "zod";

const siteSchema = z.object({
  url: z.string().url("Must be a valid URL"),
  keyword: z.string().min(1, "Keyword is required"),
});

const emailSchema = z.object({
  email: z.string().email("Must be a valid email"),
});

export async function createMonitoredSiteAction(formData: FormData) {
  const session = await auth();
  if (!session) return { error: "Unauthorized" };

  const raw = {
    url: formData.get("url") as string,
    keyword: formData.get("keyword") as string,
  };

  const parsed = siteSchema.safeParse(raw);
  if (!parsed.success) return { error: parsed.error.issues[0].message };

  try {
    await createMonitoredSite({
      ...parsed.data,
      created_by: parseInt(session.user.id),
    });
    revalidatePath("/monitoring");
    return { success: true };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "";
    if (msg.includes("Duplicate entry")) {
      return { error: "This URL is already being monitored" };
    }
    return { error: "Failed to add site" };
  }
}

export async function updateMonitoredSiteAction(id: number, formData: FormData) {
  const session = await auth();
  if (!session) return { error: "Unauthorized" };

  const raw = {
    url: formData.get("url") as string,
    keyword: formData.get("keyword") as string,
  };

  const parsed = siteSchema.safeParse(raw);
  if (!parsed.success) return { error: parsed.error.issues[0].message };

  try {
    await updateMonitoredSite(id, parsed.data);
    revalidatePath("/monitoring");
    return { success: true };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "";
    if (msg.includes("Duplicate entry")) {
      return { error: "This URL is already being monitored" };
    }
    return { error: "Failed to update site" };
  }
}

export async function toggleSiteStatusAction(id: number, currentStatus: string) {
  const session = await auth();
  if (!session) return { error: "Unauthorized" };

  const newStatus = currentStatus === "active" ? "paused" : "active";
  await updateMonitoredSite(id, { status: newStatus });
  revalidatePath("/monitoring");
  return { success: true };
}

export async function deleteMonitoredSiteAction(id: number) {
  const session = await auth();
  if (!session) return { error: "Unauthorized" };

  await deleteMonitoredSite(id);
  revalidatePath("/monitoring");
  return { success: true };
}

export async function addMonitorEmailAction(formData: FormData) {
  const session = await auth();
  if (!session) return { error: "Unauthorized" };

  const raw = { email: formData.get("email") as string };
  const parsed = emailSchema.safeParse(raw);
  if (!parsed.success) return { error: parsed.error.issues[0].message };

  try {
    await createMonitorEmail(parsed.data.email);
    revalidatePath("/monitoring");
    return { success: true };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "";
    if (msg.includes("Duplicate entry")) return { error: "Email already exists" };
    return { error: "Failed to add email" };
  }
}

export async function deleteMonitorEmailAction(id: number) {
  const session = await auth();
  if (!session) return { error: "Unauthorized" };

  await deleteMonitorEmail(id);
  revalidatePath("/monitoring");
  return { success: true };
}
