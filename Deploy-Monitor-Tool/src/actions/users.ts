"use server";

import { auth } from "@/lib/auth";
import { createUser, updateUser, updateUserPassword, getAllUsers } from "@/lib/queries/users";
import { createUserSchema } from "@/lib/validators";
import bcrypt from "bcryptjs";
import { revalidatePath } from "next/cache";

export async function getUsers() {
  const session = await auth();
  if (!session || session.user.role !== "admin") {
    throw new Error("Unauthorized");
  }
  return getAllUsers();
}

export async function createUserAction(formData: FormData) {
  const session = await auth();
  if (!session || session.user.role !== "admin") {
    return { error: "Unauthorized" };
  }

  const raw = {
    name: formData.get("name") as string,
    email: formData.get("email") as string,
    password: formData.get("password") as string,
    role: formData.get("role") as "admin" | "manager",
  };

  const parsed = createUserSchema.safeParse(raw);
  if (!parsed.success) {
    return { error: parsed.error.issues[0].message };
  }

  try {
    const hashedPassword = await bcrypt.hash(parsed.data.password, 12);
    await createUser({
      ...parsed.data,
      password: hashedPassword,
      created_by: parseInt(session.user.id),
    });
    revalidatePath("/users");
    return { success: true };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Unknown error";
    if (message.includes("Duplicate entry")) {
      return { error: "A user with this email already exists" };
    }
    return { error: "Failed to create user" };
  }
}

export async function toggleUserActiveAction(userId: number, isActive: boolean) {
  const session = await auth();
  if (!session || session.user.role !== "admin") {
    return { error: "Unauthorized" };
  }

  if (userId === parseInt(session.user.id)) {
    return { error: "You cannot deactivate your own account" };
  }

  await updateUser(userId, { is_active: isActive });
  revalidatePath("/users");
  return { success: true };
}

export async function resetPasswordAction(userId: number, newPassword: string) {
  const session = await auth();
  if (!session || session.user.role !== "admin") {
    return { error: "Unauthorized" };
  }

  if (newPassword.length < 6) {
    return { error: "Password must be at least 6 characters" };
  }

  const hashed = await bcrypt.hash(newPassword, 12);
  await updateUserPassword(userId, hashed);
  revalidatePath("/users");
  return { success: true };
}
