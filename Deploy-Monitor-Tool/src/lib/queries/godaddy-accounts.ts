import { pool } from "@/lib/db";
import { GodaddyAccountRow } from "@/lib/types";
import { ResultSetHeader } from "mysql2";

export async function getAllGodaddyAccounts() {
  const [rows] = await pool.execute<GodaddyAccountRow[]>(
    `SELECT ga.*, u.name as creator_name
     FROM godaddy_accounts ga
     LEFT JOIN users u ON ga.created_by = u.id
     ORDER BY ga.account_name ASC`
  );
  return rows;
}

export async function getGodaddyAccountById(id: number) {
  const [rows] = await pool.execute<GodaddyAccountRow[]>(
    "SELECT * FROM godaddy_accounts WHERE id = ? LIMIT 1",
    [id]
  );
  return rows[0] || null;
}

export async function createGodaddyAccount(data: {
  account_name: string;
  email: string;
  created_by: number;
}) {
  const [result] = await pool.execute<ResultSetHeader>(
    "INSERT INTO godaddy_accounts (account_name, email, created_by) VALUES (?, ?, ?)",
    [data.account_name, data.email, data.created_by]
  );
  return result.insertId;
}

export async function updateGodaddyAccount(
  id: number,
  data: { account_name?: string; email?: string }
) {
  const fields: string[] = [];
  const values: (string | number | boolean | null)[] = [];

  if (data.account_name !== undefined) {
    fields.push("account_name = ?");
    values.push(data.account_name);
  }
  if (data.email !== undefined) {
    fields.push("email = ?");
    values.push(data.email);
  }

  if (fields.length === 0) return;

  values.push(id);
  await pool.execute(
    `UPDATE godaddy_accounts SET ${fields.join(", ")} WHERE id = ?`,
    values
  );
}

export async function deleteGodaddyAccount(id: number) {
  await pool.execute("DELETE FROM godaddy_accounts WHERE id = ?", [id]);
}
