import { NextResponse } from "next/server";
import { verifyAgentToken } from "@/lib/auth-tokens";
import { getAgentByAgentId } from "@/lib/queries/agents";
import { buildEnginesSnapshotForAgent } from "@/lib/queries/server-engines";

/**
 * Agent → Monitool: "give me my engines list".
 *
 * Used as:
 *   - initial cache seed when the agent boots (Phase A bridge), and
 *   - fallback when a Phase B push failed or the agent suspects its
 *     local cache is stale (e.g. on reconnect).
 *
 * Auth: `Authorization: Bearer <agentToken>` (the long-lived JWT issued
 * at registration). The token's `sub` identifies which agent is asking,
 * so we only ever serve that agent's own server engines — no path
 * parameters required.
 *
 * Response (200):
 *   {
 *     ok: true,
 *     syncedAt: "2026-06-04T12:30:00.000Z",
 *     engines: AgentEngineConfig[]
 *   }
 *
 * Notes:
 *   - Passwords in the response are DECRYPTED plaintext. The agent must
 *     store them at rest only inside its own protected config blob.
 *   - If the agent has no linked server yet (legacy orphan), we return
 *     an empty list rather than 404 — the agent can hold an empty cache
 *     until admin provisions a server.
 */
export async function GET(request: Request) {
  const auth = verifyAgentToken(request);
  if (!auth) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const agent = await getAgentByAgentId(auth.sub);
    if (!agent) {
      return NextResponse.json({ error: "Agent not found" }, { status: 404 });
    }

    const engines = await buildEnginesSnapshotForAgent(agent.id);

    return NextResponse.json({
      ok: true,
      syncedAt: new Date().toISOString(),
      engines,
    });
  } catch (err) {
    console.error("GET /api/agent/engines failed:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
