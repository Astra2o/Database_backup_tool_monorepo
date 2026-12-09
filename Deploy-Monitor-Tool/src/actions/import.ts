"use server";

import { auth } from "@/lib/auth";
import { upsertServiceByOrderId } from "@/lib/queries/services";
import { revalidatePath } from "next/cache";
import { parse } from "date-fns";

interface ResellerClubEntry {
  order_id: string;
  domain_name: string;
  product: string;
  expiry_date: string;
  deletion_date?: string;
  customer_id: string;
  reseller_id?: string;
  expiry_timestamp?: string;
  status: string;
}

function mapStatus(status: string): string {
  const map: Record<string, string> = {
    active: "active",
    inactive: "inactive",
    suspended: "suspended",
    pendingdeleterestorable: "pending_delete",
    expired: "expired",
  };
  return map[status.toLowerCase()] || "active";
}

function parseDateStr(dateStr: string): string | null {
  if (!dateStr || dateStr.trim() === "") return null;
  try {
    const date = parse(dateStr, "MMM d, yyyy", new Date());
    if (isNaN(date.getTime())) return null;
    return date.toISOString().split("T")[0];
  } catch {
    return null;
  }
}

export async function importResellerDataAction(jsonData: string) {
  const session = await auth();
  if (!session) return { error: "Unauthorized" };

  let entries: ResellerClubEntry[];
  try {
    entries = JSON.parse(jsonData);
    if (!Array.isArray(entries)) throw new Error("Not an array");
  } catch {
    return { error: "Invalid JSON format. Expected an array of objects." };
  }

  const userId = parseInt(session.user.id);
  let created = 0;
  let updated = 0;
  let skipped = 0;
  const errors: string[] = [];

  for (const entry of entries) {
    if (!entry.order_id || !entry.domain_name) {
      skipped++;
      continue;
    }

    try {
      const result = await upsertServiceByOrderId({
        origin: "reseller_club",
        order_id: entry.order_id,
        service_type: entry.product || "Unknown",
        name: entry.domain_name,
        expiry_date: parseDateStr(entry.expiry_date),
        deletion_date: parseDateStr(entry.deletion_date || ""),
        customer_id: entry.customer_id || null,
        status: mapStatus(entry.status),
        created_by: userId,
      });

      if (result.action === "created") created++;
      else updated++;
    } catch (err) {
      errors.push(`Order ${entry.order_id}: ${err instanceof Error ? err.message : "Unknown error"}`);
      skipped++;
    }
  }

  revalidatePath("/services");

  return {
    success: true,
    summary: {
      total: entries.length,
      created,
      updated,
      skipped,
      errors: errors.slice(0, 10),
    },
  };
}
