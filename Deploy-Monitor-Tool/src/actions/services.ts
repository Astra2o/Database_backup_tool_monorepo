"use server";

import { auth } from "@/lib/auth";
import {
  createService,
  updateService,
  deleteService,
  getServiceById,
} from "@/lib/queries/services";
import { createHistoryEntry } from "@/lib/queries/history";
import { serviceSchema } from "@/lib/validators";
import { revalidatePath } from "next/cache";

export async function createServiceAction(formData: FormData) {
  const session = await auth();
  if (!session) return { error: "Unauthorized" };

  const raw = {
    origin: formData.get("origin") as string,
    godaddy_account_id: formData.get("godaddy_account_id")
      ? Number(formData.get("godaddy_account_id"))
      : null,
    service_type: formData.get("service_type") as string,
    name: formData.get("name") as string,
    creation_date: formData.get("creation_date") as string || null,
    expiry_date: formData.get("expiry_date") as string || null,
    deletion_date: formData.get("deletion_date") as string || null,
    customer_id: formData.get("customer_id") as string || null,
    order_id: formData.get("order_id") as string || null,
    status: formData.get("status") as string,
  };

  const parsed = serviceSchema.safeParse(raw);
  if (!parsed.success) {
    return { error: parsed.error.issues[0].message };
  }

  try {
    await createService({
      ...parsed.data,
      created_by: parseInt(session.user.id),
    });
    revalidatePath("/services");
    return { success: true };
  } catch {
    return { error: "Failed to create service" };
  }
}

export async function updateServiceAction(
  serviceId: number,
  formData: FormData
) {
  const session = await auth();
  if (!session) return { error: "Unauthorized" };

  const existing = await getServiceById(serviceId);
  if (!existing) return { error: "Service not found" };

  const note = formData.get("edit_note") as string;

  const newData: Record<string, unknown> = {
    origin: formData.get("origin") as string,
    godaddy_account_id: formData.get("godaddy_account_id")
      ? Number(formData.get("godaddy_account_id"))
      : null,
    service_type: formData.get("service_type") as string,
    name: formData.get("name") as string,
    creation_date: (formData.get("creation_date") as string) || null,
    expiry_date: (formData.get("expiry_date") as string) || null,
    deletion_date: (formData.get("deletion_date") as string) || null,
    customer_id: (formData.get("customer_id") as string) || null,
    order_id: (formData.get("order_id") as string) || null,
    status: formData.get("status") as string,
  };

  const trackableFields = [
    "origin",
    "service_type",
    "name",
    "creation_date",
    "expiry_date",
    "deletion_date",
    "customer_id",
    "order_id",
    "status",
    "godaddy_account_id",
  ];

  const userId = parseInt(session.user.id);

  for (const field of trackableFields) {
    const oldVal = existing[field as keyof typeof existing];
    const newVal = newData[field];

    const oldStr = oldVal == null ? "" : String(oldVal instanceof Date ? oldVal.toISOString().split("T")[0] : oldVal);
    const newStr = newVal == null ? "" : String(newVal);

    if (oldStr !== newStr) {
      await createHistoryEntry({
        service_id: serviceId,
        edited_by: userId,
        field_changed: field,
        old_value: oldStr || null,
        new_value: newStr || null,
        note,
      });
    }
  }

  try {
    await updateService(serviceId, newData);
    revalidatePath("/services");
    revalidatePath(`/services/${serviceId}`);
    return { success: true };
  } catch {
    return { error: "Failed to update service" };
  }
}

export async function deleteServiceAction(serviceId: number) {
  const session = await auth();
  if (!session) return { error: "Unauthorized" };

  try {
    await deleteService(serviceId);
    revalidatePath("/services");
    return { success: true };
  } catch {
    return { error: "Failed to delete service" };
  }
}
