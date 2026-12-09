import { callAgentHealth } from "@/lib/agent-client";
import { pool } from "@/lib/db";

/**
 * Manual liveness probe — wired to the "Check Health" dashboard button.
 *
 * In the no-polling architecture, this is the **only** place that pings
 * an agent purely to ask "are you alive?". The push dispatcher
 * (`dispatchAgentJobs`) folds liveness into its real backup-trigger
 * call, so there's no periodic /health cron anymore.
 */

const HEALTH_TIMEOUT_MS = 5_000;

export async function checkAgentHealthOnce(agentId: number) {
  const [rows] = await pool.execute(
    `SELECT id, endpoint_url, cert_fingerprint, monitool_secret_encrypted
     FROM agents WHERE id = ? LIMIT 1`,
    [agentId]
  );
  const row = (rows as Array<{
    id: number;
    endpoint_url: string | null;
    cert_fingerprint: string | null;
    monitool_secret_encrypted: string | null;
  }>)[0];
  if (!row) return { ok: false, error: "Agent not found" };
  if (
    !row.endpoint_url ||
    !row.cert_fingerprint ||
    !row.monitool_secret_encrypted
  ) {
    return { ok: false, error: "Agent has not completed registration" };
  }

  // takeBackup: false — purely a passive ping.
  const r = await callAgentHealth(
    row,
    { takeBackup: false },
    HEALTH_TIMEOUT_MS
  );
  if (r.ok) {
    await pool.execute(
      "UPDATE agents SET last_seen_at = UTC_TIMESTAMP() WHERE id = ?",
      [row.id]
    );
    return { ok: true, status: r.status, body: r.body };
  }
  return { ok: false, status: r.status, error: r.error || `HTTP ${r.status}` };
}
