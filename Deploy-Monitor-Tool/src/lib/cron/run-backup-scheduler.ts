import { randomUUID } from "crypto";
import { getActiveServersWithEngines } from "@/lib/queries/servers";
import { createBackupJob, hasTodayScheduledJobs } from "@/lib/queries/backup-jobs";
import { getBackupSettings } from "@/lib/queries/settings";
import { decryptSecret } from "@/lib/crypto";

export async function runBackupScheduler() {
  // Check if today's jobs already created
  const alreadyScheduled = await hasTodayScheduledJobs();
  if (alreadyScheduled) {
    return { skipped: true, reason: "Today's jobs already scheduled" };
  }

  const settings = await getBackupSettings();
  const [hours, minutes] = settings.backup_schedule_time.split(":").map(Number);
  const windowMs = settings.backup_window_minutes * 60 * 1000;

  // Get active servers with engines
  const rows = await getActiveServersWithEngines();

  // Group by server
  const serverMap = new Map<number, { serverId: number; serverName: string; agentId: number; projectLabel: string | null; engines: unknown[] }>();

  for (const row of rows) {
    if (!serverMap.has(row.id)) {
      serverMap.set(row.id, {
        serverId: row.id,
        serverName: row.server_name,
        agentId: row.agent_id,
        projectLabel: row.project_label,
        engines: [],
      });
    }
    const server = serverMap.get(row.id)!;
    server.engines.push({
      engine: row.engine,
      host: row.host,
      port: row.port,
      username: row.username,
      password: decryptSecret(row.password_encrypted),
      auth_options: row.auth_options,
      include_databases: row.include_databases,
      exclude_databases: row.exclude_databases,
    });
  }

  const servers = Array.from(serverMap.values());
  if (servers.length === 0) {
    return { created: 0, skipped_no_engines: 0 };
  }

  const N = servers.length;
  const today = new Date();
  today.setHours(hours, minutes, 0, 0);
  const baseTime = today.getTime();

  let created = 0;

  // Phase E — Broadcast-trigger model.
  //
  // The legacy linear stagger (`offset = i * windowMs / N`) spread starts
  // evenly across `backup_window_minutes` so that uploads back to Monitool
  // didn't form a thundering herd. In Phase E the upload pipeline is
  // decoupled from the trigger pipeline: agents produce zips in parallel
  // on their own machines (Monitool has no role during dump/compress) and
  // the new upload-permit dispatcher gates concurrent uploads centrally
  // via `backup_upload_max_concurrent`.
  //
  // Therefore the scheduler now applies a small uniform random JITTER in
  // `[0, windowMs)` to each server. With the new default of
  // `backup_window_minutes = 1`, the entire fleet is dispatched within a
  // 60-second window — friendly enough for Monitool's outbound HTTP
  // worker pool, while keeping all backups effectively parallel.
  for (let i = 0; i < N; i++) {
    const server = servers[i];
    const jitterMs = windowMs > 0 ? Math.floor(Math.random() * windowMs) : 0;
    const scheduledFor = new Date(baseTime + jitterMs);

    const jobId = randomUUID();
    await createBackupJob({
      job_id: jobId,
      agent_id: server.agentId,
      server_id: server.serverId,
      engines_snapshot: JSON.stringify(server.engines),
      scheduled_for: scheduledFor.toISOString().slice(0, 19).replace("T", " "),
      triggered_by: "schedule",
    });

    created++;
  }

  const jitterSeconds = Math.round(windowMs / 1000);
  console.log(
    `[Backup Scheduler] Created ${created} jobs for ${N} servers, broadcast within ${jitterSeconds}s jitter window`
  );

  return { created, total_servers: N };
}
