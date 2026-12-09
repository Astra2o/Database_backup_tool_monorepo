import { NextResponse } from "next/server";
import { verifyAgentToken } from "@/lib/auth-tokens";
import { getAgentByAgentId, updateAgentHeartbeat } from "@/lib/queries/agents";
import { rearmTodayFailedJobsForAgent } from "@/lib/queries/backup-jobs";
import { pushEnginesToAgent } from "@/lib/agent-engine-sync";
import { publishJobUpdate } from "@/lib/job-event-bus";

/**
 * Agent → Monitool "I'm back online" notification.
 *
 * Agent should POST here whenever its HTTP server has finished starting
 * up (after a restart, reboot, network recovery, etc.). Monitool will:
 *   1. Refresh `last_seen_at` so the dashboard shows online immediately.
 *   2. Re-arm any of today's failed jobs for this agent's server(s)
 *      (status reset to 'pending', dispatch_attempts reset to 0) so the
 *      push dispatcher picks them up on its next tick — without waiting
 *      for tomorrow's scheduled run.
 *   3. Best-effort push of the canonical engines snapshot back to the
 *      agent so any edits made while the agent was offline take effect
 *      immediately. Push failure is non-fatal — the agent can always
 *      fall back to pulling via `GET /api/agent/engines`.
 */
export async function POST(request: Request) {
  const auth = verifyAgentToken(request);
  if (!auth) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    await updateAgentHeartbeat(auth.sub);
    const rearmed = await rearmTodayFailedJobsForAgent(auth.sub);
    // Fan out the bulk failed → pending transition so any open
    // dashboards see the rearmed jobs reset to "pending" instantly.
    // Without this, the operator stares at a stale "failed" badge
    // until the next snapshot tick (or, post-event-bus refactor,
    // until the dispatcher runs and publishes pending → claimed).
    for (const jobId of rearmed.ids) {
      publishJobUpdate(jobId);
    }

    const agent = await getAgentByAgentId(auth.sub);
    let enginesPushed = false;
    let engineCount = 0;
    if (agent) {
      const pushResult = await pushEnginesToAgent(agent.id);
      enginesPushed = pushResult.pushed;
      engineCount = pushResult.engineCount;
    }

    return NextResponse.json({
      ok: true,
      rearmedJobs: rearmed.count,
      enginesPushed,
      engineCount,
    });
  } catch (err) {
    console.error("Agent reconnect error:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
