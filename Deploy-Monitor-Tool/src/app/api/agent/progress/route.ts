import { NextResponse } from "next/server";
import { verifyAgentToken } from "@/lib/auth-tokens";
import { getAgentByAgentId } from "@/lib/queries/agents";
import { updateJobProgress, ProgressState } from "@/lib/queries/backup-jobs";
import { publishJobUpdate } from "@/lib/job-event-bus";

const ALLOWED_STATES: ReadonlySet<ProgressState> = new Set([
  "queued",
  "connecting",
  "dumping",
  "compressing",
  "local_ready",
  "uploading",
  "done",
  "error",
]);

/**
 * Agent → Monitool progress reporting.
 *
 * The agent calls this throughout a backup to surface fine-grained
 * status on the dashboard:
 *   - `connecting`    — opening DB connection before dump
 *   - `dumping`       — pg_dump / mysqldump / mongodump running
 *   - `compressing`   — zipping the dump output
 *   - `uploading`     — chunked upload back to Monitool (or S3 in Phase C)
 *   - `done`          — agent's local work finished; final transition to
 *                       'completed' happens via `/api/backups/complete`
 *   - `error`         — non-fatal warning while running; for fatal
 *                       failures call `/api/backups/fail` instead
 *
 * The endpoint is idempotent — agents can send the same payload twice
 * (e.g. on retry) without side effects.
 */
export async function POST(request: Request) {
  const auth = verifyAgentToken(request);
  if (!auth) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: {
    jobId?: unknown;
    state?: unknown;
    percent?: unknown;
    current?: unknown;
    message?: unknown;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  if (typeof body.jobId !== "string" || body.jobId.length === 0) {
    return NextResponse.json(
      { error: "jobId is required" },
      { status: 400 }
    );
  }
  if (typeof body.state !== "string" || !ALLOWED_STATES.has(body.state as ProgressState)) {
    return NextResponse.json(
      { error: `state must be one of: ${Array.from(ALLOWED_STATES).join(", ")}` },
      { status: 400 }
    );
  }

  let percent: number | null = null;
  if (body.percent !== undefined && body.percent !== null) {
    if (typeof body.percent !== "number" || !Number.isFinite(body.percent)) {
      return NextResponse.json(
        { error: "percent must be a number between 0 and 100" },
        { status: 400 }
      );
    }
    percent = Math.max(0, Math.min(100, Math.round(body.percent)));
  }

  const current =
    typeof body.current === "string" ? body.current.slice(0, 255) : null;
  const message =
    typeof body.message === "string" ? body.message.slice(0, 2000) : null;

  try {
    const agent = await getAgentByAgentId(auth.sub);
    if (!agent) {
      return NextResponse.json({ error: "Agent not found" }, { status: 404 });
    }

    const result = await updateJobProgress(body.jobId, agent.id, {
      state: body.state as ProgressState,
      percent,
      current,
      message,
    });

    if (!result.updated) {
      return NextResponse.json(
        { error: "Job not found for this agent" },
        { status: 404 }
      );
    }

    // Fan out to any admin dashboard streaming this job. The SSE
    // route debounces incoming events, so even tight progress loops
    // (one POST per chunk for the dumping phase, for example) won't
    // hammer the DB.
    if (result.id != null) publishJobUpdate(result.id);

    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("Agent progress error:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
