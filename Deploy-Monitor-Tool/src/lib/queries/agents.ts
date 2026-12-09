import { pool } from "@/lib/db";
import { AgentRow } from "@/lib/types";
import { ResultSetHeader, RowDataPacket } from "mysql2";
import { decryptSecret } from "@/lib/crypto";

export async function getAgents() {
  const [rows] = await pool.execute<AgentRow[]>(
    "SELECT * FROM agents ORDER BY created_at DESC"
  );
  return rows;
}

export interface AgentWithServerRow extends RowDataPacket {
  // agents.*
  id: number;
  agent_id: string;
  hostname: string;
  is_active: boolean;
  last_seen_at: Date | null;
  token_hash: string | null;
  endpoint_url: string | null;
  cert_fingerprint: string | null;
  created_at: Date;
  /**
   * Archive timestamp. NULL = live agent. Non-null = soft-deleted; the
   * row stays so historical backup_jobs / backups remain reachable and
   * the connector can still pull any un-downloaded files.
   */
  deleted_at: Date | null;
  /**
   * True when the pending agent still has its activation key plaintext
   * cached (i.e. it can be re-copied from the Pending tab). Cleared on
   * register.
   */
  has_pending_key: boolean;
  // joined server (NULL if the agent was created via the old standalone
  // "Generate Activation Key" flow with no linked server)
  server_id: number | null;
  server_name: string | null;
  project_label: string | null;
  retention_type: string | null;
  server_is_active: boolean | null;
  // joined aggregate
  engine_count: number;
  // joined backup activity (NULL for agents with no server / no jobs yet)
  /** scheduled_for of the soonest pending backup_jobs row for this server. */
  next_scheduled_at: Date | null;
  /** Status of that pending row — useful when the row is overdue and the dispatcher hasn't claimed it yet. */
  next_scheduled_status: string | null;
  /** created_at of the most recent backups row (regardless of status). */
  last_backup_at: Date | null;
  /** status of that last backup file (downloaded / partial / failed / available / ...). */
  last_backup_status: string | null;
}

/**
 * Combined listing for the "Server Agents" page.
 *
 * Each row is an agent + its primary linked server + a count of how
 * many database engines that server has configured. Agents that were
 * spun up without a server (legacy "Generate Activation Key" flow)
 * still appear with NULL server fields so they're visible in the
 * dashboard and the admin can clean them up.
 */
export async function getAgentsWithServers() {
  const [rows] = await pool.execute<AgentWithServerRow[]>(
    `SELECT
        a.id,
        a.agent_id,
        a.hostname,
        a.is_active,
        a.last_seen_at,
        a.token_hash,
        a.endpoint_url,
        a.cert_fingerprint,
        a.created_at,
        a.deleted_at,
        (a.activation_key_encrypted IS NOT NULL) AS has_pending_key,
        s.id            AS server_id,
        s.server_name   AS server_name,
        s.project_label AS project_label,
        s.retention_type AS retention_type,
        s.is_active     AS server_is_active,
        COALESCE(
          (SELECT COUNT(*) FROM server_engines se
           WHERE se.server_id = s.id AND se.is_active = 1),
          0
        ) AS engine_count,
        -- soonest still-pending backup job for this server
        (SELECT bj.scheduled_for FROM backup_jobs bj
          WHERE bj.server_id = s.id AND bj.status = 'pending'
          ORDER BY bj.scheduled_for ASC
          LIMIT 1) AS next_scheduled_at,
        (SELECT bj.status FROM backup_jobs bj
          WHERE bj.server_id = s.id AND bj.status = 'pending'
          ORDER BY bj.scheduled_for ASC
          LIMIT 1) AS next_scheduled_status,
        -- most recent backup file row (any status)
        (SELECT b.created_at FROM backups b
          WHERE b.server_id = s.id
          ORDER BY b.created_at DESC
          LIMIT 1) AS last_backup_at,
        (SELECT b.status FROM backups b
          WHERE b.server_id = s.id
          ORDER BY b.created_at DESC
          LIMIT 1) AS last_backup_status
     FROM agents a
     LEFT JOIN servers s
       ON s.agent_id = a.id AND s.deleted_at IS NULL
     ORDER BY (a.token_hash IS NULL) ASC,   -- pending keys last
              s.project_label ASC,
              s.server_name ASC,
              a.hostname ASC`
  );
  return rows;
}

/**
 * Pending = key has been generated but the agent hasn't registered yet
 * (no token_hash). We use this to enforce "at most one pending key at a
 * time" so the admin doesn't accumulate orphan rows when they keep
 * clicking *Generate Activation Key*.
 */
export async function getPendingAgent(): Promise<AgentRow | null> {
  const [rows] = await pool.execute<AgentRow[]>(
    `SELECT * FROM agents
      WHERE token_hash IS NULL
        AND activation_key_hash IS NOT NULL
      ORDER BY created_at DESC
      LIMIT 1`
  );
  return rows[0] || null;
}

/**
 * Decrypt and return the activation key for a pending agent so the
 * admin can re-copy it from the dashboard. Returns null if the agent is
 * already registered, was generated before this feature existed (legacy
 * row with no `activation_key_encrypted`), or doesn't exist.
 */
export async function getActivationKeyPlaintext(
  agentDbId: number
): Promise<string | null> {
  const [rows] = await pool.execute<AgentRow[]>(
    "SELECT activation_key_encrypted FROM agents WHERE id = ? LIMIT 1",
    [agentDbId]
  );
  const enc = rows[0]?.activation_key_encrypted ?? null;
  if (!enc) return null;
  try {
    return decryptSecret(enc);
  } catch {
    // Encryption key rotated, corruption, etc. — caller falls back to
    // "regenerate the key" rather than crashing the UI.
    return null;
  }
}

/**
 * HARD DELETE — physically removes the row. Reserved for the
 * pending-agent revoke flow only (`revokePendingAgentAction`), where
 * the agent has never registered and therefore has no backup history
 * to preserve. Never call this on a registered agent — use
 * `softDeleteAgent` instead so historical backup_jobs / backups stay
 * intact.
 */
export async function hardDeleteAgent(id: number) {
  await pool.execute("DELETE FROM agents WHERE id = ?", [id]);
}

/**
 * Archive a registered agent. The row is kept (so `backup_jobs.agent_id`
 * FKs and the `backups` retention pipeline keep working) but
 * `deleted_at` is set, `is_active` is forced off, and the agent is
 * filtered out of every dispatch / scheduling query. Any backups that
 * haven't been picked up by a connector yet are still served until the
 * connector confirms download — see `getAvailableBackups` (no
 * `s.deleted_at` filter, intentional).
 */
export async function softDeleteAgent(id: number) {
  await pool.execute(
    "UPDATE agents SET deleted_at = UTC_TIMESTAMP(), is_active = 0 WHERE id = ? AND deleted_at IS NULL",
    [id]
  );
}

/** Reverse of `softDeleteAgent` — clears the archive flag and re-activates. */
export async function restoreAgent(id: number) {
  await pool.execute(
    "UPDATE agents SET deleted_at = NULL, is_active = 1 WHERE id = ?",
    [id]
  );
}

export async function getAgentById(id: number) {
  const [rows] = await pool.execute<AgentRow[]>(
    "SELECT * FROM agents WHERE id = ? LIMIT 1",
    [id]
  );
  return rows[0] || null;
}

export async function getAgentByAgentId(agentId: string) {
  const [rows] = await pool.execute<AgentRow[]>(
    "SELECT * FROM agents WHERE agent_id = ? LIMIT 1",
    [agentId]
  );
  return rows[0] || null;
}

export async function createAgent(data: {
  agent_id: string;
  hostname: string;
  activation_key_hash: string;
  activation_key_encrypted?: string | null;
  created_by_user_id?: number | null;
}) {
  const [result] = await pool.execute<ResultSetHeader>(
    `INSERT INTO agents (agent_id, hostname, activation_key_hash, activation_key_encrypted, created_by_user_id)
     VALUES (?, ?, ?, ?, ?)`,
    [
      data.agent_id,
      data.hostname,
      data.activation_key_hash,
      data.activation_key_encrypted ?? null,
      data.created_by_user_id ?? null,
    ]
  );
  return result.insertId;
}

export async function updateAgent(
  id: number,
  data: Partial<{
    hostname: string;
    token_hash: string;
    is_active: boolean;
    activation_key_hash: string | null;
    activation_key_encrypted: string | null;
    endpoint_url: string | null;
    cert_fingerprint: string | null;
    monitool_secret_encrypted: string | null;
  }>
) {
  const fields: string[] = [];
  const values: (string | number | boolean | null)[] = [];

  for (const [key, val] of Object.entries(data)) {
    if (val !== undefined) {
      fields.push(`${key} = ?`);
      values.push(val as string | number | boolean | null);
    }
  }

  if (fields.length === 0) return;
  values.push(id);
  await pool.execute(
    `UPDATE agents SET ${fields.join(", ")} WHERE id = ?`,
    values
  );
}

export async function updateAgentHeartbeat(agentId: string) {
  await pool.execute(
    "UPDATE agents SET last_seen_at = UTC_TIMESTAMP() WHERE agent_id = ?",
    [agentId]
  );
}

/**
 * Returns active agents that have completed registration (have endpoint_url
 * and monitool_secret) — i.e. agents Monitool can push work to.
 */
export async function getDispatchableAgents() {
  const [rows] = await pool.execute<AgentRow[]>(
    `SELECT * FROM agents
     WHERE is_active = 1
       AND deleted_at IS NULL
       AND token_hash IS NOT NULL
       AND endpoint_url IS NOT NULL
       AND monitool_secret_encrypted IS NOT NULL
     ORDER BY hostname ASC`
  );
  return rows;
}

export async function getActiveAgents() {
  const [rows] = await pool.execute<AgentRow[]>(
    "SELECT * FROM agents WHERE is_active = 1 AND deleted_at IS NULL ORDER BY hostname ASC"
  );
  return rows;
}
