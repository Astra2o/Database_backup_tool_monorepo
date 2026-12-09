import { notFound } from "next/navigation";
import { getAgentById } from "@/lib/queries/agents";
import { getServerByAgentDbId } from "@/lib/queries/servers";
import { getEnginesByServerId } from "@/lib/queries/server-engines";
import { getStoredBackupsForServer } from "@/lib/queries/connector-inventory";
import { getCollectors } from "@/lib/queries/collectors";
import { policyFromCollectorRow } from "@/lib/retention/compute-retained-backups";
import {
  getRecentFailedJobsForServer,
  getNextScheduledJobForServer,
  getActiveJobsForServer,
} from "@/lib/queries/backup-jobs";
import { AgentDetailClient } from "./agent-detail-client";

export const dynamic = "force-dynamic";

/**
 * mysql2 may return JSON columns as either parsed objects or raw strings
 * depending on driver version. Normalise here so the client always sees
 * a parsed value (or null on bad input).
 */
function parseJsonCol(v: unknown): unknown {
  if (v == null) return null;
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return null;
  }
}

export default async function AgentDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const agentDbId = parseInt(id);
  if (Number.isNaN(agentDbId)) notFound();

  const agent = await getAgentById(agentDbId);
  if (!agent) notFound();

  const server = await getServerByAgentDbId(agentDbId);
  const rawEngines = server ? await getEnginesByServerId(server.id) : [];

  const engines = rawEngines.map((e) => ({
    ...e,
    auth_options: parseJsonCol(e.auth_options),
    include_databases: parseJsonCol(e.include_databases),
    exclude_databases: parseJsonCol(e.exclude_databases),
    meta: parseJsonCol(e.meta),
  }));

  // Backup activity feed for the right-side panel. We pull both the
  // backup files (success / partial / failed-after-upload) AND the
  // failed jobs that never produced a file — the client merges them
  // into a single chronological list.
  const recentBackups = server
    ? await getStoredBackupsForServer(server.id, 50)
    : [];
  const collectors = await getCollectors();
  const primaryCollector = collectors.find((c) => c.priority === 1) ?? collectors[0] ?? null;
  const connectorRetentionPolicy = primaryCollector
    ? policyFromCollectorRow(primaryCollector)
    : null;
  const recentFailedJobs = server
    ? await getRecentFailedJobsForServer(server.id, 10)
    : [];
  const nextScheduled = server
    ? await getNextScheduledJobForServer(server.id)
    : null;
  // Phase F — in-flight jobs for the live SSE panel. Anything in
  // pending / claimed / running / local_ready / uploading is what
  // the operator wants to watch tick along on this page.
  const activeJobs = server ? await getActiveJobsForServer(server.id) : [];

  return (
    <AgentDetailClient
      agent={JSON.parse(JSON.stringify(agent))}
      server={server ? JSON.parse(JSON.stringify(server)) : null}
      engines={JSON.parse(JSON.stringify(engines))}
      recentBackups={JSON.parse(JSON.stringify(recentBackups))}
      connectorRetentionPolicy={
        connectorRetentionPolicy
          ? JSON.parse(JSON.stringify(connectorRetentionPolicy))
          : null
      }
      recentFailedJobs={JSON.parse(JSON.stringify(recentFailedJobs))}
      nextScheduled={
        nextScheduled ? JSON.parse(JSON.stringify(nextScheduled)) : null
      }
      activeJobs={JSON.parse(JSON.stringify(activeJobs))}
    />
  );
}
