import { NextResponse } from "next/server";
import { randomBytes } from "node:crypto";
import {
  verifyActivationKey,
  signAgentToken,
  hashToken,
} from "@/lib/auth-tokens";
import { encryptSecret } from "@/lib/crypto";
import { getAgents, updateAgent } from "@/lib/queries/agents";
import { ensureServerForAgent } from "@/lib/queries/servers";
import { revalidatePath } from "next/cache";

/**
 * Reverse-push registration.
 *
 * The agent generates a self-signed TLS certificate on first run and
 * exposes its HTTP API at `endpointUrl`. During registration it shares:
 *   - `activationKey` issued from the admin dashboard,
 *   - `hostname` for display,
 *   - `endpointUrl` (e.g. `https://1.2.3.4:8443`) where Monitool will push jobs,
 *   - `certFingerprint` SHA-256 of the served TLS cert (hex, any case).
 *
 * Monitool replies with:
 *   - `agentId` (UUID) and `agentToken` (JWT) for agent → Monitool calls
 *     (upload chunks, /reconnect, /whoami),
 *   - `monitoolSecret` — bearer secret the agent's HTTP server uses to
 *     authenticate incoming Monitool calls (health / start-backup).
 */
export async function POST(request: Request) {
  try {
    const body = await request.json();
    const { activationKey, hostname, endpointUrl, certFingerprint } = body as {
      activationKey?: string;
      hostname?: string;
      endpointUrl?: string;
      certFingerprint?: string;
    };

    if (!activationKey || !hostname || !endpointUrl || !certFingerprint) {
      return NextResponse.json(
        {
          error:
            "activationKey, hostname, endpointUrl and certFingerprint are all required",
        },
        { status: 400 }
      );
    }

    // Validate endpointUrl shape — must be HTTPS with a host (port optional).
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(endpointUrl);
    } catch {
      return NextResponse.json(
        { error: "endpointUrl is not a valid URL" },
        { status: 400 }
      );
    }
    if (parsedUrl.protocol !== "https:") {
      return NextResponse.json(
        { error: "endpointUrl must use HTTPS" },
        { status: 400 }
      );
    }
    if (!parsedUrl.hostname) {
      return NextResponse.json(
        { error: "endpointUrl must include a host" },
        { status: 400 }
      );
    }

    // Validate fingerprint — SHA-256 hex (64 chars after stripping colons).
    const normalizedFp = certFingerprint
      .replace(/[^0-9a-fA-F]/g, "")
      .toUpperCase();
    if (normalizedFp.length !== 64) {
      return NextResponse.json(
        { error: "certFingerprint must be a SHA-256 hex string (64 chars)" },
        { status: 400 }
      );
    }

    // Find an agent with a matching, unconsumed activation key.
    const agents = await getAgents();
    let matchedAgent = null;
    for (const agent of agents) {
      if (agent.activation_key_hash && !agent.token_hash) {
        const isMatch = await verifyActivationKey(
          activationKey,
          agent.activation_key_hash
        );
        if (isMatch) {
          matchedAgent = agent;
          break;
        }
      }
    }
    if (!matchedAgent) {
      return NextResponse.json(
        { error: "Invalid or already used activation key" },
        { status: 401 }
      );
    }

    // Issue the agent → Monitool JWT.
    const token = signAgentToken(matchedAgent.agent_id);
    const tokenHash = await hashToken(token);

    // Issue the Monitool → agent bearer secret. Store encrypted; raw
    // value is returned exactly once so the agent can stash it locally.
    const monitoolSecret = randomBytes(32).toString("hex");
    const monitoolSecretEncrypted = encryptSecret(monitoolSecret);

    // Strip a trailing slash so we can safely concatenate paths later.
    const normalizedEndpoint = endpointUrl.replace(/\/+$/, "");

    await updateAgent(matchedAgent.id, {
      hostname,
      token_hash: tokenHash,
      activation_key_hash: null,
      // Wipe the recoverable plaintext now that the key is consumed —
      // the Pending tab's "Copy Key" affordance becomes meaningless once
      // the agent is registered, and we don't want stale plaintext
      // sitting in the DB.
      activation_key_encrypted: null,
      endpoint_url: normalizedEndpoint,
      cert_fingerprint: normalizedFp,
      monitool_secret_encrypted: monitoolSecretEncrypted,
    });

    // Auto-provision a server row linked to this agent so the dashboard
    // doesn't show an orphan agent with no server. The admin can rename
    // / re-label the server afterwards — defaults: server_name=hostname,
    // project_label=NULL, retention=use_global.
    try {
      await ensureServerForAgent({
        agentDbId: matchedAgent.id,
        hostname,
        agentUuid: matchedAgent.agent_id,
        createdByUserId: matchedAgent.created_by_user_id ?? null,
      });
    } catch (err) {
      // Don't fail the whole registration if server-provisioning hits a
      // weird edge case — the admin can still hit the "Create Server"
      // button on the agent detail page to recover.
      console.error("Auto-provision server failed:", err);
    }

    revalidatePath("/backup/agents");

    return NextResponse.json({
      agentId: matchedAgent.agent_id,
      agentToken: token,
      monitoolSecret,
    });
  } catch (err) {
    console.error("Agent registration error:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
