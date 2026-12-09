import { randomUUID } from "node:crypto";
import { getAgentById } from "@/lib/queries/agents";
import {
  buildEnginesPushPayloadForAgent,
  buildToolPathsHintForAgent,
  updateEngineMeta,
} from "@/lib/queries/server-engines";
import { getServerByAgentDbId } from "@/lib/queries/servers";
import {
  callAgentUpdateEngines,
  type AgentEngineProbe,
  type AgentEnginesUpdateResponse,
} from "@/lib/agent-client";
import type { ServerEngineMeta } from "@/lib/types";

/**
 * Phase B engine-config push.
 *
 * Builds the canonical engines snapshot for `agentDbId` and pushes it
 * to that agent's `POST /api/v1/engines/update` endpoint. The agent
 * replaces its local cache atomically AND probes every engine in
 * parallel (TCP, auth, tool resolve, server version, DB count) before
 * returning a structured per-engine result. We persist every probe
 * back onto `server_engines.meta` so the dashboard can render live
 * status without re-probing.
 *
 * Failure handling: this function NEVER throws. The agent's own
 * `GET /api/agent/engines` pull (on next reconnect) is the safety net
 * for transient push failures, so callers can treat this as
 * best-effort and surface the result only for observability.
 *
 * Wire contract: `docs/db-backup/agentenginsideapi.md`. If anything in
 * here drifts from that document, the document (and the agent's Go
 * code it's generated from) wins.
 */
export interface PushEnginesResult {
  pushed: boolean;
  status: number;
  engineCount: number;
  reason?: string;
  /** Aggregate counts when probes ran. `undefined` if `probe: false` or transport failure. */
  summary?: AgentEnginesUpdateResponse["summary"];
  /** Free-form operational warnings echoed back from the agent. */
  warnings?: string[];
  /**
   * Hint resolution outcome from the agent. `true` when every
   * `tool_paths_hint` entry verified; `false` when one or more were
   * rejected (in which case `hintError` carries the human-readable
   * summary). `null` when no hints were sent or the agent didn't
   * respond. Lets the UI surface "your override didn't work" without
   * re-parsing warnings.
   */
  hintAccepted?: boolean | null;
  hintError?: string | null;
}

export async function pushEnginesToAgent(
  agentDbId: number
): Promise<PushEnginesResult> {
  const agent = await getAgentById(agentDbId);
  if (!agent) {
    return { pushed: false, status: 0, engineCount: 0, reason: "Agent not found" };
  }
  if (
    !agent.endpoint_url ||
    !agent.cert_fingerprint ||
    !agent.monitool_secret_encrypted
  ) {
    return {
      pushed: false,
      status: 0,
      engineCount: 0,
      reason: "Agent has not registered an endpoint yet",
    };
  }

  const engines = await buildEnginesPushPayloadForAgent(agentDbId);
  const toolPathsHint = await buildToolPathsHintForAgent(agentDbId);
  const requestId = randomUUID();

  // The agent silently ignores `tool_paths_hint` when the object is
  // empty, but only include the key when we actually have hints so the
  // wire payload stays clean for the common no-override case.
  const hasHint = Object.keys(toolPathsHint).length > 0;
  const result = await callAgentUpdateEngines(agent, {
    engines,
    probe: true,
    request_id: requestId,
    ...(hasHint ? { tool_paths_hint: toolPathsHint } : {}),
  });

  if (!result.ok) {
    console.warn(
      `[engines-sync] push to agent#${agentDbId} failed status=${result.status} err=${
        result.error ?? result.rawBody?.slice(0, 200) ?? "n/a"
      }`
    );
    return {
      pushed: false,
      status: result.status,
      engineCount: engines.length,
      reason: result.error ?? `HTTP ${result.status}`,
    };
  }

  const body = result.body;
  console.log(
    `[engines-sync] push to agent#${agentDbId} ok (${engines.length} engines, ${
      body?.summary?.healthy ?? 0
    } healthy / ${body?.summary?.failed ?? 0} failed)`
  );

  if (body?.warnings && body.warnings.length > 0) {
    console.warn(
      `[engines-sync] agent#${agentDbId} warnings: ${body.warnings.join("; ")}`
    );
  }
  if (body?.hint_accepted === false && body.hint_error) {
    console.warn(
      `[engines-sync] agent#${agentDbId} hint rejected: ${body.hint_error}`
    );
  }

  // Persist every probe entry into `server_engines.meta` keyed by
  // (server_id, engine). Per the contract `probes[]` is in the SAME
  // ORDER as the request's `engines[]`, so we can correlate by index;
  // we still match by `engine` defensively in case the agent reorders.
  if (body?.probed && body.probes && body.probes.length > 0) {
    try {
      const server = await getServerByAgentDbId(agentDbId);
      if (server) {
        const checkedAt = body.engines_updated_at ?? new Date().toISOString();
        for (const probe of body.probes) {
          const meta = probeToMeta(probe, body, checkedAt);
          // The probe's `engine` field is the lowercased type (mysql /
          // postgres / mongo). The DB column uses the same enum, so a
          // direct match works.
          if (probe.engine === "mysql" || probe.engine === "postgres" || probe.engine === "mongo") {
            await updateEngineMeta(server.id, probe.engine, meta);
          }
        }
      }
    } catch (err) {
      // Persistence failure should not mask the successful push —
      // log it so we still notice but keep the push reported as ok.
      console.warn(
        `[engines-sync] persisting meta for agent#${agentDbId} failed:`,
        err
      );
    }
  }

  return {
    pushed: true,
    status: result.status,
    engineCount: body?.count ?? engines.length,
    summary: body?.summary,
    warnings: body?.warnings,
    hintAccepted: hasHint ? body?.hint_accepted ?? null : null,
    hintError: hasHint ? body?.hint_error ?? null : null,
  };
}

/**
 * Map a single probe entry (plus the response-level system / agent
 * info) into the `ServerEngineMeta` row we persist. Keeps the field
 * mapping aligned with the doc's "Monitool implementation checklist"
 * (§10) so future maintenance only has to touch one place.
 */
function probeToMeta(
  probe: AgentEngineProbe,
  body: AgentEnginesUpdateResponse,
  checkedAt: string
): ServerEngineMeta {
  return {
    serverVersion: probe.serverVersion ?? null,
    dbCount: typeof probe.dbCount === "number" ? probe.dbCount : null,
    toolPath: probe.toolResolved ?? null,
    toolVersion: probe.toolVersion ?? null,
    toolDiscoveredVia: probe.toolDiscoveredVia ?? null,
    status: probe.status ?? null,
    errorCode: probe.ok ? null : probe.errorCode ?? null,
    probeError: probe.ok ? null : probe.error ?? null,
    probeHint: probe.ok ? null : probe.hint ?? null,
    checkedAt,
    agentVersion: body.agent_version ?? null,
    system: body.system ?? null,
  };
}
