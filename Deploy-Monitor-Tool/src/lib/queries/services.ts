import { pool } from "@/lib/db";
import { ServiceRow } from "@/lib/types";
import { ResultSetHeader, RowDataPacket } from "mysql2";

export interface ServiceFilters {
  origin?: string;
  status?: string;
  serviceType?: string;
  search?: string;
  customerId?: string;
  expiringWithinDays?: number;
}

export async function getServices(filters?: ServiceFilters) {
  let query = `
    SELECT s.*, u.name as created_by_name, ga.account_name as godaddy_account_name
    FROM services s
    LEFT JOIN users u ON s.created_by = u.id
    LEFT JOIN godaddy_accounts ga ON s.godaddy_account_id = ga.id
    WHERE 1=1
  `;
  const params: (string | number | boolean | null)[] = [];

  if (filters?.origin) {
    query += " AND s.origin = ?";
    params.push(filters.origin);
  }
  if (filters?.status) {
    if (filters.status === "expired") {
      query +=
        " AND (s.status = 'expired' OR (s.expiry_date IS NOT NULL AND s.expiry_date < CURDATE()))";
    } else {
      query += " AND s.status = ?";
      params.push(filters.status);
    }
  }
  if (filters?.serviceType) {
    query += " AND s.service_type = ?";
    params.push(filters.serviceType);
  }
  if (filters?.search) {
    query += " AND (s.name LIKE ? OR s.order_id LIKE ?)";
    params.push(`%${filters.search}%`, `%${filters.search}%`);
  }
  if (filters?.customerId) {
    query += " AND s.customer_id = ?";
    params.push(filters.customerId);
  }
  if (filters?.expiringWithinDays) {
    query +=
      " AND s.expiry_date IS NOT NULL AND s.expiry_date BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL ? DAY) AND s.status = 'active'";
    params.push(filters.expiringWithinDays);
  }

  query += " ORDER BY s.expiry_date ASC";

  const [rows] = await pool.execute<ServiceRow[]>(query, params);
  return rows;
}

export async function getServiceById(id: number) {
  const [rows] = await pool.execute<ServiceRow[]>(
    `SELECT s.*, u.name as created_by_name, ga.account_name as godaddy_account_name
     FROM services s
     LEFT JOIN users u ON s.created_by = u.id
     LEFT JOIN godaddy_accounts ga ON s.godaddy_account_id = ga.id
     WHERE s.id = ? LIMIT 1`,
    [id]
  );
  return rows[0] || null;
}

export async function createService(data: {
  origin: string;
  godaddy_account_id?: number | null;
  service_type: string;
  name: string;
  creation_date?: string | null;
  expiry_date?: string | null;
  deletion_date?: string | null;
  customer_id?: string | null;
  order_id?: string | null;
  status: string;
  created_by: number;
}) {
  const [result] = await pool.execute<ResultSetHeader>(
    `INSERT INTO services (origin, godaddy_account_id, service_type, name, creation_date, expiry_date, deletion_date, customer_id, order_id, status, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      data.origin,
      data.godaddy_account_id || null,
      data.service_type,
      data.name,
      data.creation_date || null,
      data.expiry_date || null,
      data.deletion_date || null,
      data.customer_id || null,
      data.order_id || null,
      data.status,
      data.created_by,
    ]
  );
  return result.insertId;
}

export async function updateService(
  id: number,
  data: Record<string, unknown>
) {
  const fields: string[] = [];
  const values: (string | number | boolean | null)[] = [];

  const allowedFields = [
    "origin",
    "godaddy_account_id",
    "service_type",
    "name",
    "creation_date",
    "expiry_date",
    "deletion_date",
    "customer_id",
    "order_id",
    "status",
  ];

  for (const key of allowedFields) {
    if (data[key] !== undefined) {
      fields.push(`${key} = ?`);
      const val = data[key] === "" ? null : data[key];
      values.push(val as string | number | boolean | null);
    }
  }

  if (fields.length === 0) return;

  values.push(id);
  await pool.execute(
    `UPDATE services SET ${fields.join(", ")} WHERE id = ?`,
    values
  );
}

export async function deleteService(id: number) {
  await pool.execute("DELETE FROM services WHERE id = ?", [id]);
}

export async function upsertServiceByOrderId(data: {
  origin: string;
  order_id: string;
  service_type: string;
  name: string;
  expiry_date: string | null;
  deletion_date: string | null;
  customer_id: string | null;
  status: string;
  created_by: number;
}) {
  const [existing] = await pool.execute<ServiceRow[]>(
    "SELECT id FROM services WHERE order_id = ? AND origin = ? LIMIT 1",
    [data.order_id, data.origin]
  );

  if (existing.length > 0) {
    await pool.execute(
      `UPDATE services SET service_type = ?, name = ?, expiry_date = ?, deletion_date = ?, customer_id = ?, status = ?, updated_at = NOW()
       WHERE order_id = ? AND origin = ?`,
      [
        data.service_type,
        data.name,
        data.expiry_date,
        data.deletion_date,
        data.customer_id,
        data.status,
        data.order_id,
        data.origin,
      ]
    );
    return { id: existing[0].id, action: "updated" as const };
  }

  const [result] = await pool.execute<ResultSetHeader>(
    `INSERT INTO services (origin, service_type, name, creation_date, expiry_date, deletion_date, customer_id, order_id, status, created_by)
     VALUES (?, ?, ?, CURDATE(), ?, ?, ?, ?, ?, ?)`,
    [
      data.origin,
      data.service_type,
      data.name,
      data.expiry_date,
      data.deletion_date,
      data.customer_id,
      data.order_id,
      data.status,
      data.created_by,
    ]
  );
  return { id: result.insertId, action: "created" as const };
}

export async function getServiceStats(expiringWithinDays = 30) {
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT
      COUNT(*) as total,
      SUM(CASE WHEN status = 'active' AND (expiry_date IS NULL OR expiry_date >= CURDATE()) THEN 1 ELSE 0 END) as active,
      SUM(CASE WHEN status = 'expired' OR (expiry_date IS NOT NULL AND expiry_date < CURDATE()) THEN 1 ELSE 0 END) as expired,
      SUM(CASE WHEN status = 'inactive' THEN 1 ELSE 0 END) as inactive,
      SUM(CASE WHEN status = 'suspended' THEN 1 ELSE 0 END) as suspended,
      SUM(CASE WHEN expiry_date IS NOT NULL AND expiry_date BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL ? DAY) AND status = 'active' THEN 1 ELSE 0 END) as expiring_soon
    FROM services`,
    [expiringWithinDays]
  );
  return rows[0];
}

export async function getDistinctServiceTypes() {
  const [rows] = await pool.execute<RowDataPacket[]>(
    "SELECT DISTINCT service_type FROM services ORDER BY service_type"
  );
  return rows.map((r) => r.service_type as string);
}

export async function getDistinctCustomerIds() {
  const [rows] = await pool.execute<RowDataPacket[]>(
    "SELECT DISTINCT customer_id FROM services WHERE customer_id IS NOT NULL ORDER BY customer_id"
  );
  return rows.map((r) => r.customer_id as string);
}
