"use server";

import { auth } from "@/lib/auth";
import {
  getCollectors,
  createCollector,
  updateCollector,
  getNextAvailablePriority,
  reorderCollectorPriorities,
  softDeleteCollector,
} from "@/lib/queries/collectors";
import { generateActivationKey, hashActivationKey } from "@/lib/auth-tokens";
import { collectorReorderSchema, collectorRetentionSchema } from "@/lib/validators";
import { getBackupSettings } from "@/lib/queries/settings";
import { updateCollectorRetention } from "@/lib/queries/connector-inventory";
import { revalidatePath } from "next/cache";
import { randomUUID } from "crypto";

export async function generateCollectorKeyAction() {
  const session = await auth();
  if (!session || session.user.role !== "admin") return { error: "Unauthorized" };

  const key = generateActivationKey("COL");
  const keyHash = await hashActivationKey(key);
  const priority = await getNextAvailablePriority();

  const settings = await getBackupSettings();
  const maxCollectors = settings.backup_max_collectors;

  if (priority > maxCollectors) {
    return { error: `Maximum ${maxCollectors} total collectors allowed` };
  }

  const collectorId = randomUUID();
  await createCollector({
    collector_id: collectorId,
    machine_name: "Pending Registration",
    activation_key_hash: keyHash,
    priority,
  });

  revalidatePath("/backup/collectors");
  return { success: true, activationKey: key };
}

export async function setPrimaryAction(id: number) {
  const session = await auth();
  if (!session || session.user.role !== "admin") return { error: "Unauthorized" };

  const all = await getCollectors();
  const currentPrimary = all.find((c) => c.priority === 1);

  if (currentPrimary && currentPrimary.id !== id) {
    // Swap: current primary becomes next available fallback
    const maxPriority = Math.max(...all.map((c) => c.priority));
    await updateCollector(currentPrimary.id, { priority: maxPriority > 1 ? maxPriority : 2 });
  }

  await updateCollector(id, { priority: 1 });
  revalidatePath("/backup/collectors");
  return { success: true };
}

export async function reorderFallbacksAction(formData: FormData) {
  const session = await auth();
  if (!session || session.user.role !== "admin") return { error: "Unauthorized" };

  const raw = JSON.parse(formData.get("collectors") as string);
  const parsed = collectorReorderSchema.safeParse({ collectors: raw });
  if (!parsed.success) {
    return { error: parsed.error.issues[0].message };
  }

  const settings = await getBackupSettings();
  const maxCollectors = settings.backup_max_collectors;
  const collectors = parsed.data.collectors;

  if (collectors.length > maxCollectors) {
    return { error: `Maximum ${maxCollectors} total collectors allowed` };
  }

  const primaryCount = collectors.filter((c) => c.priority === 1).length;
  if (primaryCount > 1) {
    return { error: "Only one primary collector (priority 1) is allowed" };
  }

  const fallbackCount = collectors.filter((c) => c.priority > 1).length;
  if (fallbackCount > maxCollectors - 1) {
    return { error: `Maximum ${maxCollectors - 1} fallback collectors allowed` };
  }

  if (collectors.some((c) => c.priority > maxCollectors || c.priority < 1)) {
    return { error: `Collector priority must be between 1 and ${maxCollectors}` };
  }

  await reorderCollectorPriorities(collectors);
  revalidatePath("/backup/collectors");
  return { success: true };
}

export async function deactivateCollectorAction(id: number) {
  const session = await auth();
  if (!session || session.user.role !== "admin") return { error: "Unauthorized" };

  await updateCollector(id, { is_active: false });
  revalidatePath("/backup/collectors");
  return { success: true };
}

export async function activateCollectorAction(id: number) {
  const session = await auth();
  if (!session || session.user.role !== "admin") return { error: "Unauthorized" };

  await updateCollector(id, { is_active: true });
  revalidatePath("/backup/collectors");
  return { success: true };
}

export async function deleteCollectorAction(id: number) {
  const session = await auth();
  if (!session || session.user.role !== "admin") return { error: "Unauthorized" };

  try {
    await softDeleteCollector(id);
    revalidatePath("/backup/collectors");
    return { success: true };
  } catch {
    return { error: "Failed to delete collector" };
  }
}

export async function updateCollectorRetentionAction(
  id: number,
  formData: FormData
) {
  const session = await auth();
  if (!session || session.user.role !== "admin") return { error: "Unauthorized" };

  const parsed = collectorRetentionSchema.safeParse({
    retention_daily_days: formData.get("retention_daily_days"),
    retention_weekly_sundays: formData.get("retention_weekly_sundays"),
    retention_yearly_slots: formData.get("retention_yearly_slots"),
  });

  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "Invalid retention policy" };
  }

  await updateCollectorRetention(id, parsed.data);
  revalidatePath("/backup/collectors");
  revalidatePath(`/backup/collectors/${id}`);
  return { success: true };
}
