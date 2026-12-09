"use server";

import { auth } from "@/lib/auth";
import {
  createEngine,
  updateEngine,
  deleteEngine,
  getEngineById,
} from "@/lib/queries/server-engines";
import { getServerById } from "@/lib/queries/servers";
import { encryptSecret } from "@/lib/crypto";
import { serverEngineSchema } from "@/lib/validators";
import { revalidatePath } from "next/cache";
import { pushEnginesToAgent, type PushEnginesResult } from "@/lib/agent-engine-sync";

/**
 * Resolve the agent attached to a server and push the latest engines
 * snapshot. Returns the push result so callers that want to surface
 * the agent's reply (e.g. the tool-path-edit flow) can do so; other
 * callers can ignore it. Errors are swallowed because the agent's
 * pull endpoint (`GET /api/agent/engines`) is the safety net.
 */
async function notifyAgentOfEngineChange(
  serverId: number
): Promise<PushEnginesResult | null> {
  try {
    const server = await getServerById(serverId);
    if (!server || !server.agent_id) return null;
    return await pushEnginesToAgent(server.agent_id);
  } catch (err) {
    console.warn(
      `[engines-sync] notify agent for server#${serverId} failed:`,
      err
    );
    return null;
  }
}

export async function addEngineAction(formData: FormData) {
  const session = await auth();
  if (!session || session.user.role !== "admin") return { error: "Unauthorized" };

  // `tool_path_hint` is optional on add — only persist when the
  // operator opted in via the "Add custom tool path" checkbox AND
  // typed something non-blank. Anything else stays NULL so the agent
  // uses its auto-discovery resolver.
  const hintRaw = ((formData.get("tool_path_hint") as string) || "").trim();
  const toolPathHint = hintRaw.length > 0 ? hintRaw : null;

  const raw = {
    server_id: Number(formData.get("server_id")),
    engine: formData.get("engine") as string,
    host: (formData.get("host") as string) || "localhost",
    port: Number(formData.get("port")),
    username: formData.get("username") as string,
    password: formData.get("password") as string,
    auth_options: formData.get("auth_options")
      ? JSON.parse(formData.get("auth_options") as string)
      : null,
    include_databases: formData.get("include_databases")
      ? JSON.parse(formData.get("include_databases") as string)
      : null,
    exclude_databases: formData.get("exclude_databases")
      ? JSON.parse(formData.get("exclude_databases") as string)
      : null,
    is_active: formData.get("is_active") !== "false",
    tool_path_hint: toolPathHint,
  };

  const parsed = serverEngineSchema.safeParse(raw);
  if (!parsed.success) {
    return { error: parsed.error.issues[0].message };
  }

  // Password is allowed to be blank — covers DBs configured for socket
  // auth, IAM auth, trust auth, etc. Empty string still goes through
  // the encryption pipeline so the column stays NOT NULL-compatible.
  try {
    const passwordEncrypted = encryptSecret(parsed.data.password ?? "");

    await createEngine({
      server_id: parsed.data.server_id,
      engine: parsed.data.engine,
      host: parsed.data.host,
      port: parsed.data.port,
      username: parsed.data.username,
      password_encrypted: passwordEncrypted,
      auth_options: parsed.data.auth_options
        ? JSON.stringify(parsed.data.auth_options)
        : null,
      include_databases: parsed.data.include_databases
        ? JSON.stringify(parsed.data.include_databases)
        : null,
      exclude_databases: parsed.data.exclude_databases
        ? JSON.stringify(parsed.data.exclude_databases)
        : null,
      is_active: parsed.data.is_active,
      tool_path_hint: parsed.data.tool_path_hint ?? null,
    });

    revalidatePath(`/backup/servers/${parsed.data.server_id}`);
    revalidatePath("/backup/agents");

    await notifyAgentOfEngineChange(parsed.data.server_id);

    return { success: true };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Failed to add engine";
    if (msg.includes("Duplicate entry")) {
      return { error: "This engine type is already configured for this server" };
    }
    return { error: msg };
  }
}

/**
 * Update an engine's connection/auth/scope settings.
 *
 * Important: when `password` is blank the stored password is LEFT
 * UNCHANGED — operator can edit host/port/etc. without re-typing the
 * DB password. Same for `tool_path_hint`: only updated when the field
 * is explicitly present in the FormData, so partial form submissions
 * don't accidentally null it.
 *
 * Returns the agent push result so the UI can tell the operator
 * whether the hint was accepted, surface warnings, etc. (mirrors the
 * shape of `updateEngineToolPathAction`).
 */
export async function updateEngineAction(
  engineId: number,
  formData: FormData
): Promise<
  | { success: true; push: PushEnginesResult | null }
  | { error: string }
> {
  const session = await auth();
  if (!session || session.user.role !== "admin") return { error: "Unauthorized" };

  const serverId = Number(formData.get("server_id"));
  const data: Record<string, unknown> = {
    host: (formData.get("host") as string) || "localhost",
    port: Number(formData.get("port")),
    username: formData.get("username") as string,
    is_active: formData.get("is_active") !== "false",
  };

  const password = formData.get("password") as string;
  if (password) {
    data.password_encrypted = encryptSecret(password);
  }

  const authOptions = formData.get("auth_options") as string;
  if (authOptions) {
    data.auth_options = authOptions;
  }

  const includeDbs = formData.get("include_databases") as string;
  data.include_databases = includeDbs ? includeDbs : null;

  const excludeDbs = formData.get("exclude_databases") as string;
  data.exclude_databases = excludeDbs ? excludeDbs : null;

  // Optional operator-set CLI directory override. Only touched when
  // the form actually submitted the field (lets callers do
  // partial-form edits without nulling the hint).
  if (formData.has("tool_path_hint")) {
    const hintRaw = ((formData.get("tool_path_hint") as string) || "").trim();
    data.tool_path_hint = hintRaw.length > 0 ? hintRaw : null;
  }

  try {
    await updateEngine(engineId, data as Parameters<typeof updateEngine>[1]);
  } catch {
    return { error: "Failed to update engine" };
  }

  revalidatePath(`/backup/servers/${serverId}`);
  revalidatePath("/backup/agents");

  const push = await notifyAgentOfEngineChange(serverId);

  return { success: true, push };
}

/**
 * Set / clear the operator-supplied tool path hint for one engine.
 *
 * Workflow:
 *   1. Persist the hint (or `NULL` to clear) on `server_engines.tool_path_hint`.
 *   2. Trigger a full engine push to the linked agent so the new hint
 *      takes effect on the next probe — the agent re-resolves the
 *      tool using the hint and reports back via `meta.toolPath` /
 *      `meta.toolDiscoveredVia`.
 *   3. Return the push result so the UI can show whether the agent
 *      accepted the hint (`hintAccepted`), the resulting probe
 *      summary, and any warnings (e.g. "hint failed, fell back to
 *      PATH"). The DB write succeeds even when the push fails — the
 *      hint sticks and will be retried on the next push.
 *
 * `hint` is the DIRECTORY that contains the CLI binary (e.g.
 * `C:\xampp\mysql\bin`), NOT the executable path itself — see
 * `docs/db-backup/agentenginsideapi.md` §2.2 + §6 (`monitool` tier).
 */
export async function updateEngineToolPathAction(
  engineId: number,
  hint: string | null
): Promise<
  | {
      success: true;
      cleared: boolean;
      push: PushEnginesResult | null;
    }
  | { error: string }
> {
  const session = await auth();
  if (!session || session.user.role !== "admin") return { error: "Unauthorized" };

  const engine = await getEngineById(engineId);
  if (!engine) return { error: "Engine not found" };

  const trimmed = typeof hint === "string" ? hint.trim() : "";
  const cleared = trimmed.length === 0;
  const nextHint = cleared ? null : trimmed;

  try {
    await updateEngine(engineId, { tool_path_hint: nextHint });
  } catch {
    return { error: "Failed to save tool path" };
  }

  revalidatePath(`/backup/servers/${engine.server_id}`);
  revalidatePath("/backup/agents");

  const push = await notifyAgentOfEngineChange(engine.server_id);

  return { success: true, cleared, push };
}

export async function removeEngineAction(engineId: number, serverId: number) {
  const session = await auth();
  if (!session || session.user.role !== "admin") return { error: "Unauthorized" };

  try {
    await deleteEngine(engineId);
    revalidatePath(`/backup/servers/${serverId}`);
    revalidatePath("/backup/agents");

    await notifyAgentOfEngineChange(serverId);

    return { success: true };
  } catch {
    return { error: "Failed to remove engine" };
  }
}
