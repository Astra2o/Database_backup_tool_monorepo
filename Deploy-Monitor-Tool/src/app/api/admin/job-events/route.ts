import { auth } from "@/lib/auth";
import {
  ACTIVE_JOB_STATUSES,
  getJobLiveSnapshots,
  type JobLiveSnapshot,
} from "@/lib/queries/backup-jobs";
import { subscribeJobUpdates } from "@/lib/job-event-bus";

/**
 * Admin live-event feed for backup jobs (Phase F + event-bus rework).
 *
 * Wire spec
 * ---------
 *  GET /api/admin/job-events?jobIds=1,2,3
 *
 * Returns a `text/event-stream` keyed by job. Two push triggers:
 *
 *  1. **Event-driven** — every mutation path that touches a job row
 *     calls `publishJobUpdate(id)` on the in-process event bus. The
 *     SSE route subscribes to events for its watched IDs and pushes a
 *     fresh DB snapshot (debounced 250 ms to collapse bursts). This
 *     is the common case — pending → claimed → running →
 *     local_ready → uploading → completed transitions all flow
 *     through here with sub-second latency and zero idle polling.
 *
 *  2. **10 s upload poll** — only while at least one watched job is
 *     in `status='uploading'`. Chunk progress is updated via
 *     `backup_uploads` writes that we deliberately do *not* publish
 *     from (would be a per-chunk flood), so we still need a timer to
 *     refresh the byte-accurate progress bar. The moment the last
 *     uploading job leaves that state, the timer stops.
 *
 * The stream auto-terminates once every watched job has reached a
 * terminal status (completed / failed / cancelled), so a dashboard
 * that just opened to watch an in-flight upload silently closes the
 * connection when the upload is done. The client also sees an
 * explicit `done` event so it knows not to reconnect.
 *
 * Auth — same level as `getJobDetailAction`: any logged-in admin
 * session. The `/backup/*` routes that drive this UI are already
 * admin-gated in `authConfig`, so this is consistent.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UPLOAD_POLL_INTERVAL_MS = 10_000;
const KEEPALIVE_INTERVAL_MS = 25_000;
// Debounce window for event-driven pushes. Mutation endpoints that
// touch the same job in quick succession (e.g. /agent/progress
// transitioning status='running' + writing progress fields in one go)
// collapse into a single snapshot, saving redundant DB hits and SSE
// frames.
const EVENT_DEBOUNCE_MS = 250;
// Hard cap on how many jobs a single SSE connection will track. 20
// matches the per-page slice in `jobs-client.tsx` — the dashboard only
// shows live progress for the most-recent in-flight backups, so any
// extra IDs from a stale tab can be silently dropped.
const MAX_JOB_IDS = 20;

const ACTIVE_SET = new Set<string>(ACTIVE_JOB_STATUSES);

function parseJobIds(raw: string | null): number[] {
  if (!raw) return [];
  const seen = new Set<number>();
  for (const piece of raw.split(",")) {
    const n = parseInt(piece.trim(), 10);
    if (Number.isInteger(n) && n > 0) seen.add(n);
    if (seen.size >= MAX_JOB_IDS) break;
  }
  return Array.from(seen);
}

/**
 * Slim, JSON-serialisable shape sent to the client. We deliberately
 * convert every Date to ISO so the client can pass it straight to
 * `new Date(…)` / `date-fns` without extra normalisation. Keys mirror
 * the existing client interfaces in `jobs-client.tsx` so the SSE
 * payload can override the SSR-rendered row in place.
 */
interface JobSnapshotPayload {
  id: number;
  job_id: string;
  server_id: number;
  status: string;
  triggered_by: string;
  error_message: string | null;
  dispatch_attempts: number;
  last_dispatch_at: string | null;
  progress_state: string | null;
  progress_percent: number | null;
  progress_current: string | null;
  progress_message: string | null;
  progress_updated_at: string | null;
  scheduled_for: string;
  claimed_at: string | null;
  started_at: string | null;
  local_ready_at: string | null;
  upload_permit_sent_at: string | null;
  completed_at: string | null;
  local_size_bytes: number | null;
  upload_attempts: number;
  server_name: string | null;
  project_label: string | null;
  agent_hostname: string | null;
  upload: {
    total_chunks: number;
    received_chunks: number;
    expected_size_bytes: number | null;
    status: string;
    updated_at: string | null;
    percent: number;
    uploaded_bytes: number | null;
  } | null;
}

function isoOrNull(d: Date | string | null | undefined): string | null {
  if (!d) return null;
  if (typeof d === "string") return d;
  return d.toISOString();
}

function toPayload(row: JobLiveSnapshot): JobSnapshotPayload {
  // Upload progress — only present once the agent has opened a
  // chunked upload. We derive `percent` server-side so the client
  // never has to defend against divide-by-zero, and we derive
  // `uploaded_bytes` from chunks × avg chunk size when the agent
  // didn't pre-report `expected_size_bytes`.
  let upload: JobSnapshotPayload["upload"] = null;
  if (row.upload_total_chunks != null && row.upload_received_chunks != null) {
    const total = Math.max(0, row.upload_total_chunks);
    const received = Math.max(0, row.upload_received_chunks);
    const percent =
      total === 0 ? 0 : Math.min(100, Math.round((received / total) * 100));
    const expected = row.upload_expected_size_bytes ?? row.local_size_bytes;
    const uploadedBytes =
      expected != null && total > 0
        ? Math.min(expected, Math.round((received / total) * expected))
        : null;
    upload = {
      total_chunks: total,
      received_chunks: received,
      expected_size_bytes: expected,
      status: row.upload_status ?? "initialized",
      updated_at: isoOrNull(row.upload_updated_at),
      percent,
      uploaded_bytes: uploadedBytes,
    };
  }

  return {
    id: row.id,
    job_id: row.job_id,
    server_id: row.server_id,
    status: row.status,
    triggered_by: row.triggered_by,
    error_message: row.error_message,
    dispatch_attempts: row.dispatch_attempts,
    last_dispatch_at: isoOrNull(row.last_dispatch_at),
    progress_state: row.progress_state,
    progress_percent: row.progress_percent,
    progress_current: row.progress_current,
    progress_message: row.progress_message,
    progress_updated_at: isoOrNull(row.progress_updated_at),
    scheduled_for: isoOrNull(row.scheduled_for) ?? new Date(0).toISOString(),
    claimed_at: isoOrNull(row.claimed_at),
    started_at: isoOrNull(row.started_at),
    local_ready_at: isoOrNull(row.local_ready_at),
    upload_permit_sent_at: isoOrNull(row.upload_permit_sent_at),
    completed_at: isoOrNull(row.completed_at),
    local_size_bytes: row.local_size_bytes,
    upload_attempts: row.upload_attempts,
    server_name: row.server_name,
    project_label: row.project_label,
    agent_hostname: row.agent_hostname,
    upload,
  };
}

export async function GET(request: Request) {
  const session = await auth();
  if (!session || session.user.role !== "admin") {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  const url = new URL(request.url);
  const jobIds = parseJobIds(url.searchParams.get("jobIds"));
  if (jobIds.length === 0) {
    return new Response(
      JSON.stringify({ error: "jobIds query parameter is required" }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      let closed = false;
      // Mutable so cleanup() can clear/null these out from anywhere
      // (event handler, abort signal, terminal-state auto-close).
      let uploadPollTimer: NodeJS.Timeout | null = null;
      let debounceTimer: NodeJS.Timeout | null = null;
      let keepAliveTimer: NodeJS.Timeout | null = null;
      let unsubscribe: (() => void) | null = null;
      // Watch set is captured by reference inside subscribeJobUpdates,
      // so mutating it (when a job goes terminal) automatically
      // narrows future event delivery — no need to re-subscribe.
      const watchSet = new Set<number>(jobIds);

      const send = (event: string, data: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(
            encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
          );
        } catch {
          closed = true;
        }
      };
      const sendComment = (comment: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`: ${comment}\n\n`));
        } catch {
          closed = true;
        }
      };
      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (uploadPollTimer) clearInterval(uploadPollTimer);
        if (debounceTimer) clearTimeout(debounceTimer);
        if (keepAliveTimer) clearInterval(keepAliveTimer);
        if (unsubscribe) unsubscribe();
        uploadPollTimer = null;
        debounceTimer = null;
        keepAliveTimer = null;
        unsubscribe = null;
        try {
          controller.close();
        } catch {
          // Already closed.
        }
      };

      // First handshake event — lets the client confirm the stream is
      // alive and grab a `serverTime` it can use to detect clock skew
      // without making a second request.
      send("connected", {
        jobIds,
        serverTime: new Date().toISOString(),
        uploadPollIntervalMs: UPLOAD_POLL_INTERVAL_MS,
      });

      const pushSnapshot = async () => {
        if (closed) return;
        try {
          // Only query rows we still care about — once a job goes
          // terminal we drop it from the watch set so subsequent
          // pushes stay narrow.
          const watchedIds = Array.from(watchSet);
          if (watchedIds.length === 0) {
            // Nothing left to watch (everything went terminal between
            // the last push and now). Send `done` and close.
            send("done", { reason: "all-jobs-terminal" });
            cleanup();
            return;
          }

          const rows = await getJobLiveSnapshots(watchedIds);
          const payloads = rows.map(toPayload);
          send("snapshot", {
            jobs: payloads,
            at: new Date().toISOString(),
          });

          // Reconcile watch set against current statuses:
          //   - drop terminal jobs so the bus subscriber stops
          //     forwarding their events,
          //   - drop missing rows (DB-deleted) so a dangling ID can't
          //     keep the stream open forever.
          const seen = new Set<number>();
          for (const p of payloads) {
            seen.add(p.id);
            if (!ACTIVE_SET.has(p.status)) watchSet.delete(p.id);
          }
          for (const id of watchedIds) {
            if (!seen.has(id)) watchSet.delete(id);
          }

          // Start / stop the 10-s upload poll based on whether any
          // *still-watched* job is in `uploading`. This is the only
          // place chunk progress flows through — the chunk endpoint
          // intentionally doesn't publish to the bus (per-chunk would
          // be a flood).
          const hasUploading = payloads.some(
            (p) => p.status === "uploading" && watchSet.has(p.id)
          );
          if (hasUploading && !uploadPollTimer) {
            uploadPollTimer = setInterval(pushSnapshot, UPLOAD_POLL_INTERVAL_MS);
          } else if (!hasUploading && uploadPollTimer) {
            clearInterval(uploadPollTimer);
            uploadPollTimer = null;
          }

          if (watchSet.size === 0) {
            send("done", { reason: "all-jobs-terminal" });
            cleanup();
          }
        } catch (err) {
          console.error("[job-events] snapshot fetch failed:", err);
          send("error", {
            message:
              err instanceof Error
                ? err.message
                : "Failed to fetch job snapshots",
          });
        }
      };

      // Coalesce bursts of bus events into a single DB read. The
      // dispatcher and the agent's progress report can both touch the
      // same job within a few ms; we don't want to fire two snapshots
      // back-to-back.
      const scheduleEventPush = () => {
        if (closed) return;
        if (debounceTimer) return;
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          pushSnapshot();
        }, EVENT_DEBOUNCE_MS);
      };

      unsubscribe = subscribeJobUpdates(watchSet, scheduleEventPush);

      // Fire one immediately so the client gets a populated snapshot
      // before the first mutation arrives.
      pushSnapshot();

      // SSE keepalive — comment frames (`: keepalive\n\n`) are ignored
      // by EventSource but they keep idle proxies from collapsing the
      // connection. Needed because an idle dashboard (no events, no
      // uploading) can now genuinely have nothing else on the wire.
      keepAliveTimer = setInterval(() => {
        sendComment("keepalive");
      }, KEEPALIVE_INTERVAL_MS);

      request.signal.addEventListener("abort", cleanup);
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      // Disable proxy buffering on nginx-style frontends so chunks
      // flush immediately. Mirrors what the collector SSE route does.
      "X-Accel-Buffering": "no",
    },
  });
}
