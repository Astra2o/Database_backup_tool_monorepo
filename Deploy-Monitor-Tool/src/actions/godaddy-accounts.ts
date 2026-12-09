"use server";

import { auth } from "@/lib/auth";
import {
  createGodaddyAccount,
  updateGodaddyAccount,
  deleteGodaddyAccount,
} from "@/lib/queries/godaddy-accounts";
import { godaddyAccountSchema } from "@/lib/validators";
import { revalidatePath } from "next/cache";

export async function createGodaddyAccountAction(formData: FormData) {
  const session = await auth();
  if (!session) return { error: "Unauthorized" };

  const raw = {
    account_name: formData.get("account_name") as string,
    email: formData.get("email") as string,
  };

  const parsed = godaddyAccountSchema.safeParse(raw);
  if (!parsed.success) {
    return { error: parsed.error.issues[0].message };
  }

  try {
    await createGodaddyAccount({
      ...parsed.data,
      created_by: parseInt(session.user.id),
    });
    revalidatePath("/godaddy-accounts");
    return { success: true };
  } catch {
    return { error: "Failed to create account" };
  }
}

export async function updateGodaddyAccountAction(
  id: number,
  formData: FormData
) {
  const session = await auth();
  if (!session) return { error: "Unauthorized" };

  const raw = {
    account_name: formData.get("account_name") as string,
    email: formData.get("email") as string,
  };

  const parsed = godaddyAccountSchema.safeParse(raw);
  if (!parsed.success) {
    return { error: parsed.error.issues[0].message };
  }

  try {
    await updateGodaddyAccount(id, parsed.data);
    revalidatePath("/godaddy-accounts");
    return { success: true };
  } catch {
    return { error: "Failed to update account" };
  }
}

export async function deleteGodaddyAccountAction(id: number) {
  const session = await auth();
  if (!session) return { error: "Unauthorized" };

  try {
    await deleteGodaddyAccount(id);
    revalidatePath("/godaddy-accounts");
    return { success: true };
  } catch {
    return { error: "Failed to delete account. It may be linked to services." };
  }
}
