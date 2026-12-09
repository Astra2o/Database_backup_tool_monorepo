import { pool } from "@/lib/db";
import { ServerRow } from "@/lib/types";
import { ResultSetHeader, RowDataPacket } from "mysql2";

export interface ServerFilters {
  search?: string;
  projectLabel?: string;
  isActive?: boolean;
}

export async function getServers(filters?: ServerFilters) {
  let query = `
    SELECT s.*, a.hostname as agent_hostname, a.last_seen_at as agent_last_seen, a.token_hash as agent_token_hash, u.name as created_by_name
    FROM servers s
    LEFT JOIN agents a ON s.agent_id = a.id
    LEFT JOIN users u ON s.created_by = u.id
    WHERE s.deleted_at IS NULL
  `;
  const params: (string | number | boolean)[] = [];

  if (filters?.search) {
    query += " AND (s.server_name LIKE ? OR s.project_label LIKE ?)";
    params.push(`%${filters.search}%`, `%${filters.search}%`);
  }
  if (filters?.projectLabel) {
    query += " AND s.project_label = ?";
    params.push(filters.projectLabel);
  }
  if (filters?.isActive !== undefined) {
    query += " AND s.is_active = ?";
    params.push(filters.isActive);
  }

  query += " ORDER BY s.project_label ASC, s.server_name ASC";

  const [rows] = await pool.execute<ServerRow[]>(query, params);
  return rows;
}

export async function getServerById(id: number) {
  const [rows] = await pool.execute<ServerRow[]>(
    `SELECT s.*, a.hostname as agent_hostname, a.last_seen_at as agent_last_seen, a.token_hash as agent_token_hash, u.name as created_by_name
     FROM servers s
     LEFT JOIN agents a ON s.agent_id = a.id
     LEFT JOIN users u ON s.created_by = u.id
     WHERE s.id = ? AND s.deleted_at IS NULL LIMIT 1`,
    [id]
  );
  return rows[0] || null;
}

/**
 * Idempotently make sure this agent has a server row attached.
 *
 * Called from the agent registration endpoint so the moment an agent
 * comes online there's already a server entity tied to it — the admin
 * doesn't have to fill out a separate "add server" form. Server name
 * defaults to the agent's hostname; on a uniqueness collision we
 * append a short suffix from the agent's UUID so we don't trip the
 * UNIQUE(server_name) constraint.
 *
 * Returns the server row's id (existing or newly created).
 */
export async function ensureServerForAgent(input: {
  agentDbId: number;
  hostname: string;
  agentUuid: string;
  createdByUserId: number | null;
}): Promise<number> {
  const [existing] = await pool.execute<ServerRow[]>(
    "SELECT id FROM servers WHERE agent_id = ? AND deleted_at IS NULL LIMIT 1",
    [input.agentDbId]
  );
  if (existing[0]) return existing[0].id;

  const baseName = (input.hostname || "").trim() || `agent-${input.agentUuid.slice(0, 8)}`;

  // Try the bare hostname first, then progressively-suffixed variants.
  // Stops at 5 attempts — at that point something else is wrong.
  const candidates = [
    baseName,
    `${baseName}-${input.agentUuid.slice(0, 8)}`,
    `${baseName}-${input.agentUuid.slice(0, 12)}`,
    `${baseName}-${input.agentDbId}`,
    `${baseName}-${input.agentDbId}-${Date.now()}`,
  ];

  for (const candidate of candidates) {
    try {
      const [result] = await pool.execute<ResultSetHeader>(
        `INSERT INTO servers (server_name, agent_id, project_label, retention_type, is_active, created_by)
         VALUES (?, ?, NULL, 'use_global', 1, ?)`,
        [candidate, input.agentDbId, input.createdByUserId]
      );
      return result.insertId;
    } catch (err: unknown) {
      const code = (err as { code?: string } | null)?.code;
      if (code === "ER_DUP_ENTRY") continue;
      throw err;
    }
  }

  throw new Error(
    `Could not provision a unique server_name for agent ${input.agentUuid} (${baseName})`
  );
}

/** Returns the (single) live server row pointing at this agent, or null. */
export async function getServerByAgentDbId(agentDbId: number) {
  const [rows] = await pool.execute<ServerRow[]>(
    `SELECT s.*, a.hostname as agent_hostname, a.last_seen_at as agent_last_seen, a.token_hash as agent_token_hash, u.name as created_by_name
     FROM servers s
     LEFT JOIN agents a ON s.agent_id = a.id
     LEFT JOIN users u ON s.created_by = u.id
     WHERE s.agent_id = ? AND s.deleted_at IS NULL
     ORDER BY s.id ASC
     LIMIT 1`,
    [agentDbId]
  );
  return rows[0] || null;
}

export async function createServer(data: {
  server_name: string;
  project_label?: string | null;
  agent_id?: number | null;
  retention_type: string;
  retention_value?: number | null;
  is_active?: boolean;
  created_by: number;
}) {
  const [result] = await pool.execute<ResultSetHeader>(
    `INSERT INTO servers (server_name, project_label, agent_id, retention_type, retention_value, is_active, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      data.server_name,
      data.project_label || null,
      data.agent_id || null,
      data.retention_type,
      data.retention_value || null,
      data.is_active !== false,
      data.created_by,
    ]
  );
  return result.insertId;
}

export async function updateServer(
  id: number,
  data: Record<string, unknown>
) {
  const fields: string[] = [];
  const values: (string | number | boolean | null)[] = [];

  const allowedFields = [
    "server_name",
    "project_label",
    "agent_id",
    "retention_type",
    "retention_value",
    "retention_days",
    "is_active",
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
    `UPDATE servers SET ${fields.join(", ")} WHERE id = ?`,
    values
  );
}

export async function deleteServer(id: number) {
  await pool.execute(
    "UPDATE servers SET deleted_at = UTC_TIMESTAMP(), is_active = 0 WHERE id = ? AND deleted_at IS NULL",
    [id]
  );
}

export async function getActiveServersWithEngines() {
  // INNER JOIN agents enforces "agent must exist, be active, and not
  // archived" — the daily scheduler is the only place new backup_jobs
  // are created, so filtering here is what makes the
  // "deactivated agent stops scheduling" + "archived agent stops
  // scheduling" rules actually work.
  //
  // INNER JOIN server_engines enforces "≥1 active engine" — servers
  // without engines are silently skipped (also surfaced in the UI as
  // "Awaiting engine config").
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT s.id, s.server_name, s.agent_id, s.project_label,
            se.id as engine_id, se.engine, se.host, se.port, se.username,
            se.password_encrypted, se.auth_options, se.include_databases, se.exclude_databases
     FROM servers s
     INNER JOIN agents a ON a.id = s.agent_id
     INNER JOIN server_engines se ON se.server_id = s.id AND se.is_active = 1
     WHERE s.is_active = 1
       AND s.deleted_at IS NULL
       AND s.agent_id IS NOT NULL
       AND a.is_active = 1
       AND a.deleted_at IS NULL
     ORDER BY s.id ASC, se.engine ASC`
  );
  return rows;
}

export async function getDistinctProjectLabels() {
  const [rows] = await pool.execute<RowDataPacket[]>(
    "SELECT DISTINCT project_label FROM servers WHERE project_label IS NOT NULL ORDER BY project_label"
  );
  return rows.map((r) => r.project_label as string);
}

export async function getServerLastBackup(serverId: number) {
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT b.created_at, b.status, b.file_size
     FROM backups b
     WHERE b.server_id = ?
     ORDER BY b.created_at DESC
     LIMIT 1`,
    [serverId]
  );
  return rows[0] || null;
}
