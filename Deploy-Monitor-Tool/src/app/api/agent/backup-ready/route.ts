import { NextResponse } from "next/server";
import { verifyAgentToken } from "@/lib/auth-tokens";
import { getAgentByAgentId } from "@/lib/queries/agents";
import {
  getLocalReadyQueuePosition,
  markJobLocalReady,
} from "@/lib/queries/backup-jobs";
import { publishJobUpdate } from "@/lib/job-event-bus";

/**
 * Agent → Monitool — "the zip is on local disk, ready to upload".
 *
 * Phase E moved the upload phase behind a permit handshake. After the
 * agent finishes dumping + compressing, it persists the result to its
 * local queue dir and calls this endpoint. Monitool flips the job to
 * `status='local_ready'`, captures the manifest, and the upload-permit
 * dispatcher will grant `POST /api/v1/upload-now` as soon as there is
 * free capacity within `backup_upload_max_concurrent`.
 *
 * The response includes the agent's current FIFO position in the
 * upload queue so the agent can surface that on its own log line
 * ("waiting for slot, position 4").
 *
 * Idempotent — re-posting the same body (e.g. after an agent reboot
 * that survived the local zip) is a no-op that refreshes the
 * timestamp.
 */
export async function POST(request: Request) {
  const auth = verifyAgentToken(request);
  if (!auth) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: {
    jobId?: unknown;
    sizeBytes?: unknown;
    sha256?: unknown;
    dbCount?: unknown;
    partial?: unknown;
    partialReason?: unknown;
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
  if (
    typeof body.sizeBytes !== "number" ||
    !Number.isFinite(body.sizeBytes) ||
    body.sizeBytes < 0
  ) {
    return NextResponse.json(
      { error: "sizeBytes must be a non-negative number" },
      { status: 400 }
    );
  }
  if (typeof body.sha256 !== "string" || !/^[0-9a-fA-F]{64}$/.test(body.sha256)) {
    return NextResponse.json(
      { error: "sha256 must be a 64-character hex string" },
      { status: 400 }
    );
  }

  let dbCount: number | null = null;
  if (body.dbCount !== undefined && body.dbCount !== null) {
    if (typeof body.dbCount !== "number" || !Number.isFinite(body.dbCount) || body.dbCount < 0) {
      return NextResponse.json(
        { error: "dbCount must be a non-negative integer" },
        { status: 400 }
      );
    }
    dbCount = Math.floor(body.dbCount);
  }

  const partial = body.partial === true || body.partial === 1;
  const partialReason =
    typeof body.partialReason === "string"
      ? body.partialReason.slice(0, 4000)
      : null;

  try {
    const agent = await getAgentByAgentId(auth.sub);
    if (!agent) {
      return NextResponse.json({ error: "Agent not found" }, { status: 404 });
    }

    const result = await markJobLocalReady(body.jobId, agent.id, {
      sizeBytes: Math.floor(body.sizeBytes),
      sha256: body.sha256.toLowerCase(),
      dbCount,
      partial,
      partialReason,
    });

    if (!result.updated) {
      // Either the job UUID doesn't match this agent, or it's already
      // moved past `local_ready` (uploading / completed / failed). The
      // agent should treat a 409 as terminal — Monitool has already
      // decided where this job is going.
      return NextResponse.json(
        {
          error:
            "Job is not in a state that accepts a backup-ready notification (already uploading / completed / failed / unknown for this agent)",
        },
        { status: 409 }
      );
    }

    // Notify live dashboards — this is the running → local_ready
    // transition the operator was waiting for.
    if (result.id != null) publishJobUpdate(result.id);

    const queuePosition = await getLocalReadyQueuePosition(body.jobId);
    return NextResponse.json({ ok: true, queuePosition });
  } catch (err) {
    console.error("Agent backup-ready error:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
