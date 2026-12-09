"use server";

import { auth } from "@/lib/auth";
import {
  createAgent,
  getAgentById,
  getActivationKeyPlaintext,
  getPendingAgent,
  hardDeleteAgent,
  softDeleteAgent,
  restoreAgent,
  updateAgent,
} from "@/lib/queries/agents";
import {
  ensureServerForAgent,
  getServerByAgentDbId,
  deleteServer,
} from "@/lib/queries/servers";
import { generateActivationKey, hashActivationKey } from "@/lib/auth-tokens";
import { encryptSecret } from "@/lib/crypto";
import { revalidatePath } from "next/cache";
import { randomUUID } from "crypto";
import { checkAgentHealthOnce } from "@/lib/cron/agent-healthcheck";

/**
 * Create a fresh agent activation key — or reuse the existing pending
 * one if a previous key hasn't been activated yet.
 *
 * Rule: at most one pending key may exist at a time. If the admin
 * clicks *Generate Activation Key* while a pending agent already
 * exists, we return the existing key (decrypted from
 * `activation_key_encrypted`) instead of provisioning another orphan
 * row. The caller can show the modal exactly the same way as a fresh
 * key — the `reused` flag lets the UI add a hint like "this is your
 * existing pending key".
 *
 * No server form is needed — the server row is auto-provisioned the
 * moment the agent registers (see `/api/agent/register`). We track the
 * admin who generated the key so the auto-created server can be
 * attributed to them.
 */
export async function generateAgentKeyAction() {
  const session = await auth();
  if (!session || session.user.role !== "admin") return { error: "Unauthorized" };

  // Reuse an existing pending key if one is recoverable so we don't
  // accumulate orphan agent rows on every button click.
  const pending = await getPendingAgent();
  if (pending) {
    const existing = await getActivationKeyPlaintext(pending.id);
    if (existing) {
      return {
        success: true,
        activationKey: existing,
        reused: true,
        agentDbId: pending.id,
      };
    }
    // Legacy pending row that was created before the encrypted-key
    // feature shipped — we can't recover the plaintext, so let the
    // admin know to revoke it before generating a new one.
    return {
      error:
        "An older pending activation key exists but its plaintext is no longer recoverable. Revoke it from the Pending tab and try again.",
    };
  }

  const key = generateActivationKey("AGENT");
  const keyHash = await hashActivationKey(key);
  const keyEncrypted = encryptSecret(key);

  const agentId = randomUUID();
  const insertId = await createAgent({
    agent_id: agentId,
    hostname: "Pending Registration",
    activation_key_hash: keyHash,
    activation_key_encrypted: keyEncrypted,
    created_by_user_id: parseInt(session.user.id),
  });

  revalidatePath("/backup/agents");
  return {
    success: true,
    activationKey: key,
    reused: false,
    agentDbId: insertId,
  };
}

/**
 * Re-fetch the plaintext activation key for a pending agent so the
 * admin can copy it again from the Pending tab without regenerating.
 * Only works while the key has never been used — once an agent
 * registers, `activation_key_encrypted` is wiped.
 */
export async function getPendingActivationKeyAction(
  agentDbId: number
): Promise<{ activationKey: string } | { error: string }> {
  const session = await auth();
  if (!session || session.user.role !== "admin") return { error: "Unauthorized" };

  const agent = await getAgentById(agentDbId);
  if (!agent) return { error: "Agent not found" };
  if (agent.token_hash) {
    return { error: "This agent has already registered" };
  }

  const key = await getActivationKeyPlaintext(agentDbId);
  if (!key) {
    return {
      error:
        "Plaintext key is not recoverable — revoke this pending agent and generate a new one.",
    };
  }
  return { activationKey: key };
}

/**
 * Hard-delete a pending agent row so the admin can generate a fresh
 * activation key. This is the ONLY path that physically removes an
 * agent — safe because pending agents have no backup history. For
 * registered agents use `archiveAgentAction` instead (soft delete).
 */
export async function revokePendingAgentAction(agentDbId: number) {
  const session = await auth();
  if (!session || session.user.role !== "admin") return { error: "Unauthorized" };

  const agent = await getAgentById(agentDbId);
  if (!agent) return { error: "Agent not found" };
  if (agent.token_hash) {
    return {
      error:
        "This agent has already registered — archive it instead of revoking the key.",
    };
  }

  await hardDeleteAgent(agentDbId);
  revalidatePath("/backup/agents");
  return { success: true };
}

/**
 * Archive a registered agent (soft delete).
 *
 * Effects:
 *  - `agents.deleted_at` is stamped, `is_active` forced off → the
 *    daily scheduler and the dispatcher both skip it from now on.
 *  - The linked server (if any) is soft-deleted as well so it drops
 *    out of "active servers" UIs alongside its agent.
 *  - Historical `backup_jobs` and `backups` rows are LEFT INTACT. Any
 *    backup that hasn't been picked up by a connector yet continues
 *    to be delivered until the connector confirms download
 *    (`/api/backups/confirm`) — that's the only place backups are
 *    physically removed from storage.
 *
 * Reversible via `restoreAgentAction`. Refuses to archive pending
 * (never-registered) agents — those should be revoked instead.
 */
export async function archiveAgentAction(agentDbId: number) {
  const session = await auth();
  if (!session || session.user.role !== "admin") return { error: "Unauthorized" };

  const agent = await getAgentById(agentDbId);
  if (!agent) return { error: "Agent not found" };
  if (!agent.token_hash) {
    return {
      error:
        "This agent hasn't registered yet — revoke its pending key instead of archiving.",
    };
  }
  if (agent.deleted_at) {
    return { error: "Agent is already archived" };
  }

  await softDeleteAgent(agentDbId);

  // Drop the linked server too so it disappears from server-centric
  // UIs. We keep the soft-deleted row (deleteServer is itself a soft
  // delete) so backups stay reachable.
  const server = await getServerByAgentDbId(agentDbId);
  if (server) {
    await deleteServer(server.id);
  }

  revalidatePath("/backup/agents");
  revalidatePath(`/backup/agents/${agentDbId}`);
  return { success: true };
}

/**
 * Bring an archived agent back. Clears `deleted_at` and re-activates
 * it. The server that was archived alongside it is NOT auto-restored —
 * the admin can either re-create one (via the agent detail page's
 * "Create Server" button) or manually un-archive via the DB if they
 * really need the same row back.
 */
export async function restoreAgentAction(agentDbId: number) {
  const session = await auth();
  if (!session || session.user.role !== "admin") return { error: "Unauthorized" };

  const agent = await getAgentById(agentDbId);
  if (!agent) return { error: "Agent not found" };
  if (!agent.deleted_at) {
    return { error: "Agent is not archived" };
  }

  await restoreAgent(agentDbId);
  revalidatePath("/backup/agents");
  revalidatePath(`/backup/agents/${agentDbId}`);
  return { success: true };
}

/**
 * Fallback path for agents that were registered before the auto-provision
 * logic existed (legacy orphans). Triggered by the "Create Server" button
 * on the agent detail page. Same defaults as the register endpoint:
 * server_name = hostname, project_label = NULL, retention = use_global.
 */
export async function ensureServerForAgentAction(agentDbId: number) {
  const session = await auth();
  if (!session || session.user.role !== "admin") return { error: "Unauthorized" };

  const agent = await getAgentById(agentDbId);
  if (!agent) return { error: "Agent not found" };

  try {
    const serverId = await ensureServerForAgent({
      agentDbId: agent.id,
      hostname: agent.hostname,
      agentUuid: agent.agent_id,
      createdByUserId: agent.created_by_user_id ?? parseInt(session.user.id),
    });
    revalidatePath("/backup/agents");
    revalidatePath(`/backup/agents/${agent.id}`);
    return { success: true, serverId };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to create server";
    return { error: msg };
  }
}

export async function deactivateAgentAction(id: number) {
  const session = await auth();
  if (!session || session.user.role !== "admin") return { error: "Unauthorized" };

  await updateAgent(id, { is_active: false });
  revalidatePath("/backup/agents");
  return { success: true };
}

export async function activateAgentAction(id: number) {
  const session = await auth();
  if (!session || session.user.role !== "admin") return { error: "Unauthorized" };

  await updateAgent(id, { is_active: true });
  revalidatePath("/backup/agents");
  return { success: true };
}

/**
 * Manually probe an agent's `/api/v1/health` endpoint and update
 * `last_seen_at` on success. Surfaces the result to the dashboard for
 * inline toast feedback. Always returns a discriminated `{ ok, … }`
 * shape so the client can narrow it without `"error" in result` games.
 */
export async function checkAgentHealthAction(
  id: number
): Promise<
  | { ok: true; status: number; body: unknown }
  | { ok: false; status?: number; error: string }
> {
  const session = await auth();
  if (!session) return { ok: false, error: "Unauthorized" };

  const result = await checkAgentHealthOnce(id);
  revalidatePath("/backup/agents");

  if (result.ok) {
    return { ok: true, status: result.status ?? 200, body: result.body };
  }
  return {
    ok: false,
    status: result.status,
    error: result.error ?? "Unknown error",
  };
}
