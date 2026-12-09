import { pool } from "@/lib/db";
import { UserRow } from "@/lib/types";
import { ResultSetHeader } from "mysql2";

export async function getUserByEmail(email: string) {
  const [rows] = await pool.execute<UserRow[]>(
    "SELECT * FROM users WHERE email = ? LIMIT 1",
    [email]
  );
  return rows[0] || null;
}

export async function getUserById(id: number) {
  const [rows] = await pool.execute<UserRow[]>(
    "SELECT * FROM users WHERE id = ? LIMIT 1",
    [id]
  );
  return rows[0] || null;
}

export async function getAllUsers() {
  const [rows] = await pool.execute<UserRow[]>(
    `SELECT u.*, creator.name as creator_name
     FROM users u
     LEFT JOIN users creator ON u.created_by = creator.id
     ORDER BY u.created_at DESC`
  );
  return rows;
}

export async function createUser(data: {
  name: string;
  email: string;
  password: string;
  role: "admin" | "manager";
  created_by: number;
}) {
  const [result] = await pool.execute<ResultSetHeader>(
    "INSERT INTO users (name, email, password, role, created_by) VALUES (?, ?, ?, ?, ?)",
    [data.name, data.email, data.password, data.role, data.created_by]
  );
  return result.insertId;
}

export async function updateUser(
  id: number,
  data: { name?: string; email?: string; is_active?: boolean }
) {
  const fields: string[] = [];
  const values: (string | number | boolean | null)[] = [];

  if (data.name !== undefined) {
    fields.push("name = ?");
    values.push(data.name);
  }
  if (data.email !== undefined) {
    fields.push("email = ?");
    values.push(data.email);
  }
  if (data.is_active !== undefined) {
    fields.push("is_active = ?");
    values.push(data.is_active);
  }

  if (fields.length === 0) return;

  values.push(id);
  await pool.execute(
    `UPDATE users SET ${fields.join(", ")} WHERE id = ?`,
    values
  );
}

export async function updateUserPassword(id: number, hashedPassword: string) {
  await pool.execute("UPDATE users SET password = ? WHERE id = ?", [
    hashedPassword,
    id,
  ]);
}
