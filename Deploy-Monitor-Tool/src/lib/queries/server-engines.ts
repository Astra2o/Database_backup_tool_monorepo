import { pool } from "@/lib/db";
import { ServerEngineRow, ServerEngineMeta } from "@/lib/types";
import { ResultSetHeader } from "mysql2";
import { decryptSecret } from "@/lib/crypto";
import type { AgentEnginesUpdatePushEngine } from "@/lib/agent-client";

/**
 * Canonical, agent-ready engine record.
 *
 * Used by:
 *   - the dispatcher when it embeds engines in a backup job snapshot,
 *   - `GET /api/agent/engines` when the agent self-seeds its local cache,
 *   - `pushEnginesToAgent` when admin edits push live to the agent.
 *
 * Password is the **decrypted** value — never serialise this through any
 * caching layer or log.
 */
export interface AgentEngineConfig {
  engine: "mysql" | "postgres" | "mongo";
  host: string;
  port: number;
  username: string;
  password: string;
  auth_options: unknown;
  include_databases: unknown;
  exclude_databases: unknown;
  is_active: boolean;
  /**
   * Operator-supplied directory hint for the engine's CLI tool. Used
   * by `buildToolPathsHintForAgent` to assemble the `tool_paths_hint`
   * map on the push payload. Not part of the per-engine wire shape —
   * the agent expects hints in a top-level object keyed by engine
   * group. See `docs/db-backup/agentenginsideapi.md` §2.2.
   */
  tool_path_hint: string | null;
}

/**
 * Shape an engine row for agent consumption. Decrypts the password and
 * normalises JSON-string columns into parsed objects so the agent
 * receives ready-to-use data.
 */
function toAgentEngine(row: ServerEngineRow): AgentEngineConfig {
  const parseJson = (v: unknown) => {
    if (v == null) return null;
    if (typeof v !== "string") return v;
    try {
      return JSON.parse(v);
    } catch {
      return null;
    }
  };
  return {
    engine: row.engine as AgentEngineConfig["engine"],
    host: row.host,
    port: row.port,
    username: row.username,
    password: row.password_encrypted ? decryptSecret(row.password_encrypted) : "",
    auth_options: parseJson(row.auth_options),
    include_databases: parseJson(row.include_databases),
    exclude_databases: parseJson(row.exclude_databases),
    is_active: !!row.is_active,
    tool_path_hint: row.tool_path_hint ?? null,
  };
}

/** Decrypted snapshot for every (active + inactive) engine on this server. */
export async function buildEnginesSnapshotForServer(
  serverId: number
): Promise<AgentEngineConfig[]> {
  const rows = await getEnginesByServerId(serverId);
  return rows.map(toAgentEngine);
}

/**
 * Decrypted snapshot for whichever server is linked to this agent.
 * Returns `[]` if the agent doesn't have a server yet (e.g. legacy
 * orphan that hasn't been provisioned).
 */
export async function buildEnginesSnapshotForAgent(
  agentDbId: number
): Promise<AgentEngineConfig[]> {
  const [rows] = await pool.execute<ServerEngineRow[]>(
    `SELECT se.*
       FROM server_engines se
       JOIN servers s ON s.id = se.server_id AND s.deleted_at IS NULL
      WHERE s.agent_id = ?
      ORDER BY se.engine ASC`,
    [agentDbId]
  );
  return rows.map(toAgentEngine);
}

/**
 * Convert the in-DB `auth_options` value into the opaque string the
 * agent's `POST /api/v1/engines/update` body expects (see
 * `agentenginsideapi.md` §2.3 — Mongo only, ignored otherwise).
 *
 * Historic Monitool builds stored `auth_options` as a JSON object
 * (e.g. `{ authSource: "admin" }`); the new agent contract is a flat
 * connection-string fragment (`"authSource=admin"`). We accept both:
 *
 *   - `null` / `undefined`             → `null`
 *   - already a string                 → passed through unchanged
 *   - object                           → URL-encoded `key=value&…`
 *   - anything else                    → `null` (fail closed)
 */
function authOptionsToAgentString(opts: unknown): string | null {
  if (opts == null) return null;
  if (typeof opts === "string") return opts.length > 0 ? opts : null;
  if (typeof opts === "object") {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(opts as Record<string, unknown>)) {
      if (v == null) continue;
      params.set(k, String(v));
    }
    const s = params.toString();
    return s.length > 0 ? s : null;
  }
  return null;
}

function toStringArrayOrNull(v: unknown): string[] | null {
  if (!Array.isArray(v) || v.length === 0) return null;
  return v.filter((x): x is string => typeof x === "string");
}

/**
 * Translate a Monitool engine record into the wire shape required by
 * `POST /api/v1/engines/update`. Drops `is_active` (the agent-side
 * cache is now an active-only set), normalises `auth_options` to a
 * Mongo-style opaque string, and coerces include / exclude lists to
 * `string[] | null`.
 */
function toAgentPushEngine(row: AgentEngineConfig): AgentEnginesUpdatePushEngine {
  return {
    engine: row.engine,
    host: row.host,
    port: row.port,
    username: row.username,
    password: row.password,
    auth_options: authOptionsToAgentString(row.auth_options),
    include_databases: toStringArrayOrNull(row.include_databases),
    exclude_databases: toStringArrayOrNull(row.exclude_databases),
  };
}

/**
 * Build the canonical engines push payload for an agent. Pulls every
 * engine row linked to this agent's server, decrypts passwords, drops
 * any inactive entries (the new agent cache treats absence as "not
 * configured"), and serialises the result into the shape documented
 * in `docs/db-backup/agentenginsideapi.md` §2.3.
 */
export async function buildEnginesPushPayloadForAgent(
  agentDbId: number
): Promise<AgentEnginesUpdatePushEngine[]> {
  const all = await buildEnginesSnapshotForAgent(agentDbId);
  return all.filter((e) => e.is_active).map(toAgentPushEngine);
}

/**
 * Build the `tool_paths_hint` map for `POST /api/v1/engines/update`
 * from the operator-supplied per-engine directory overrides
 * (`server_engines.tool_path_hint`). Keyed by engine group as required
 * by the spec (§2.2). Only engines that have a non-empty hint AND are
 * present in the push payload (i.e. active) contribute — sending a
 * hint for an engine that isn't being pushed would just generate
 * noise on the agent side.
 */
export async function buildToolPathsHintForAgent(
  agentDbId: number
): Promise<Record<string, string>> {
  const all = await buildEnginesSnapshotForAgent(agentDbId);
  const hint: Record<string, string> = {};
  for (const e of all) {
    if (!e.is_active) continue;
    const dir = e.tool_path_hint?.trim();
    if (dir) hint[e.engine] = dir;
  }
  return hint;
}

export async function getEnginesByServerId(serverId: number) {
  const [rows] = await pool.execute<ServerEngineRow[]>(
    "SELECT * FROM server_engines WHERE server_id = ? ORDER BY engine ASC",
    [serverId]
  );
  return rows;
}

export async function getEngineById(id: number) {
  const [rows] = await pool.execute<ServerEngineRow[]>(
    "SELECT * FROM server_engines WHERE id = ? LIMIT 1",
    [id]
  );
  return rows[0] || null;
}

export async function createEngine(data: {
  server_id: number;
  engine: string;
  host: string;
  port: number;
  username: string;
  password_encrypted: string;
  auth_options?: string | null;
  include_databases?: string | null;
  exclude_databases?: string | null;
  is_active?: boolean;
  tool_path_hint?: string | null;
}) {
  const [result] = await pool.execute<ResultSetHeader>(
    `INSERT INTO server_engines (server_id, engine, host, port, username, password_encrypted, auth_options, include_databases, exclude_databases, is_active, tool_path_hint)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      data.server_id,
      data.engine,
      data.host,
      data.port,
      data.username,
      data.password_encrypted,
      data.auth_options || null,
      data.include_databases || null,
      data.exclude_databases || null,
      data.is_active !== false,
      data.tool_path_hint ?? null,
    ]
  );
  return result.insertId;
}

export async function updateEngine(
  id: number,
  data: Partial<{
    host: string;
    port: number;
    username: string;
    password_encrypted: string;
    auth_options: string | null;
    include_databases: string | null;
    exclude_databases: string | null;
    is_active: boolean;
    tool_path_hint: string | null;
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
    `UPDATE server_engines SET ${fields.join(", ")} WHERE id = ?`,
    values
  );
}

export async function deleteEngine(id: number) {
  await pool.execute("DELETE FROM server_engines WHERE id = ?", [id]);
}

/**
 * Persist agent-reported probe data on a single engine row, identified
 * by the `(server_id, engine)` unique key. Used by the engines-sync
 * flow after `POST /api/v1/engines/update` so the dashboard can show
 * the live DB version and the agent's installed binary / data paths.
 */
export async function updateEngineMeta(
  serverId: number,
  engine: "mysql" | "postgres" | "mongo",
  meta: ServerEngineMeta
): Promise<void> {
  await pool.execute(
    "UPDATE server_engines SET meta = ? WHERE server_id = ? AND engine = ?",
    [JSON.stringify(meta), serverId, engine]
  );
}

export async function getActiveEnginesByServerId(serverId: number) {
  const [rows] = await pool.execute<ServerEngineRow[]>(
    "SELECT * FROM server_engines WHERE server_id = ? AND is_active = 1 ORDER BY engine ASC",
    [serverId]
  );
  return rows;
}
