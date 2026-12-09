import { randomUUID } from "crypto";
import { getServerById } from "@/lib/queries/servers";
import { getActiveEnginesByServerId } from "@/lib/queries/server-engines";
import { createBackupJob, hasActiveJobForServer } from "@/lib/queries/backup-jobs";
import { decryptSecret } from "@/lib/crypto";

/**
 * Creates a manual backup job for a server.
 * Used by both admin UI trigger and collector request-backup.
 */
export async function createManualJob(
  serverId: number,
  trigger: {
    triggered_by: "manual_admin" | "manual_collector" | "manual_retry";
    triggered_by_user_id?: number | null;
    triggered_by_collector_id?: number | null;
  }
): Promise<{ success: true; jobId: string } | { success: false; error: string; existingJobId?: string }> {
  const server = await getServerById(serverId);
  if (!server) {
    return { success: false, error: "Server not found" };
  }
  if (!server.is_active) {
    return { success: false, error: "Server is inactive" };
  }
  if (!server.agent_id) {
    return { success: false, error: "No agent assigned to this server" };
  }

  // Check for existing active job
  const activeJob = await hasActiveJobForServer(serverId);
  if (activeJob.exists) {
    return {
      success: false,
      error: "An active backup job already exists for this server",
      existingJobId: activeJob.jobId,
    };
  }

  // Build engines snapshot
  const engines = await getActiveEnginesByServerId(serverId);
  if (engines.length === 0) {
    return { success: false, error: "No active engines configured for this server" };
  }

  const enginesSnapshot = engines.map((e) => ({
    engine: e.engine,
    host: e.host,
    port: e.port,
    username: e.username,
    password: decryptSecret(e.password_encrypted),
    auth_options: e.auth_options,
    include_databases: e.include_databases,
    exclude_databases: e.exclude_databases,
  }));

  const jobId = randomUUID();
  await createBackupJob({
    job_id: jobId,
    agent_id: server.agent_id,
    server_id: serverId,
    engines_snapshot: JSON.stringify(enginesSnapshot),
    scheduled_for: new Date().toISOString().slice(0, 19).replace("T", " "),
    triggered_by: trigger.triggered_by,
    triggered_by_user_id: trigger.triggered_by_user_id || null,
    triggered_by_collector_id: trigger.triggered_by_collector_id || null,
  });

  return { success: true, jobId };
}
