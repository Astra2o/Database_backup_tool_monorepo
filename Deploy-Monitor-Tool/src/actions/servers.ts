"use server";

import { auth } from "@/lib/auth";
import {
  createServer,
  updateServer,
  deleteServer,
  getServerById,
} from "@/lib/queries/servers";
import { createAgent } from "@/lib/queries/agents";
import { generateActivationKey, hashActivationKey } from "@/lib/auth-tokens";
import { serverSchema } from "@/lib/validators";
import { revalidatePath } from "next/cache";
import { randomUUID } from "crypto";
import { pool } from "@/lib/db";

export async function createServerAction(formData: FormData) {
  const session = await auth();
  if (!session || session.user.role !== "admin") return { error: "Unauthorized" };

  const serverName = formData.get("server_name") as string;
  const projectLabel = (formData.get("project_label") as string) || null;
  const retentionType = (formData.get("retention_type") as string) || "use_global";
  const retentionValue = formData.get("retention_value") ? Number(formData.get("retention_value")) : null;

  const raw = {
    server_name: serverName,
    project_label: projectLabel,
    agent_id: null,
    retention_type: retentionType,
    retention_value: retentionValue,
    is_active: true,
  };

  const parsed = serverSchema.safeParse(raw);
  if (!parsed.success) {
    return { error: parsed.error.issues[0].message };
  }

  // Pre-check for duplicate server name to avoid orphaned pending agents
  try {
    const [existing] = await pool.execute(
      "SELECT id FROM servers WHERE server_name = ? AND deleted_at IS NULL LIMIT 1",
      [parsed.data.server_name]
    );
    if (Array.isArray(existing) && existing.length > 0) {
      return { error: "A server with this name already exists" };
    }
  } catch (err: unknown) {
    return { error: "Failed to check existing servers" };
  }

  try {
    // Generate agent activation key
    const key = generateActivationKey("AGENT");
    const keyHash = await hashActivationKey(key);
    const agentUUID = randomUUID();

    // Create pending agent
    const agentId = await createAgent({
      agent_id: agentUUID,
      hostname: `Pending: ${parsed.data.server_name}`,
      activation_key_hash: keyHash,
    });

    // Create server linked to new agent
    const id = await createServer({
      ...parsed.data,
      project_label: parsed.data.project_label || null,
      agent_id: agentId,
      retention_value: parsed.data.retention_value || null,
      created_by: parseInt(session.user.id),
    });

    revalidatePath("/backup/servers");
    revalidatePath("/backup/agents");
    return { success: true, id, activationKey: key };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Failed to create server";
    return { error: msg };
  }
}

export async function checkAgentStatusAction(serverId: number) {
  const session = await auth();
  if (!session) return { error: "Unauthorized" };

  try {
    const server = await getServerById(serverId);
    if (!server) return { error: "Server not found" };

    return {
      connected:
        server.agent_token_hash !== null && server.agent_token_hash !== undefined,
      agentId: server.agent_id ?? null,
    };
  } catch {
    return { error: "Failed to check agent status" };
  }
}

export async function updateServerAction(
  serverId: number,
  formData: FormData
) {
  const session = await auth();
  if (!session || session.user.role !== "admin") return { error: "Unauthorized" };

  const retentionDaysRaw = formData.get("retention_days");
  const retentionDays =
    retentionDaysRaw === "" || retentionDaysRaw === null
      ? null
      : Number(retentionDaysRaw);

  const data: Record<string, unknown> = {
    server_name: formData.get("server_name") as string,
    project_label: (formData.get("project_label") as string) || null,
    agent_id: formData.get("agent_id") ? Number(formData.get("agent_id")) : null,
    retention_type: (formData.get("retention_type") as string) || "use_global",
    retention_value: formData.get("retention_value") ? Number(formData.get("retention_value")) : null,
    retention_days: retentionDays,
    is_active: formData.get("is_active") !== "false",
  };

  try {
    await updateServer(serverId, data);
    revalidatePath("/backup/agents");
    if (data.agent_id) {
      revalidatePath(`/backup/agents/${data.agent_id}`);
    }
    return { success: true };
  } catch {
    return { error: "Failed to update server" };
  }
}

export async function deleteServerAction(serverId: number) {
  const session = await auth();
  if (!session || session.user.role !== "admin") return { error: "Unauthorized" };

  try {
    await deleteServer(serverId);
    revalidatePath("/backup/agents");
    return { success: true };
  } catch {
    return { error: "Failed to delete server" };
  }
}
