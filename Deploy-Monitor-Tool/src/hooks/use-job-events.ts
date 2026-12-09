"use client";

import { useEffect, useRef, useState } from "react";

/**
 * Live snapshot shape pushed by `/api/admin/job-events`. Mirrors the
 * `JobSnapshotPayload` interface in the route handler — kept here as
 * a structural type so the client never imports a server module
 * (which would drag mysql2 into the browser bundle).
 */
export interface JobLiveEvent {
  id: number;
  job_id: string;
  server_id: number;
  status: string;
  triggered_by: string;
  error_message: string | null;
  dispatch_attempts: number;
  last_dispatch_at: string | null;
  progress_state:
    | "queued"
    | "connecting"
    | "dumping"
    | "compressing"
    | "local_ready"
    | "uploading"
    | "done"
    | "error"
    | null;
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

export type JobLiveStatus =
  | "idle"
  | "connecting"
  | "open"
  | "closed"
  | "error";

export interface UseJobEventsResult {
  /** Map of jobId → latest snapshot received from the SSE stream. */
  snapshots: Map<number, JobLiveEvent>;
  /** Connection lifecycle for status indicators in the UI. */
  status: JobLiveStatus;
  /** ISO timestamp of the most recent `snapshot` event (any job). */
  lastUpdateAt: string | null;
}

/**
 * Subscribe to live job events for the supplied IDs.
 *
 * - When `jobIds` is empty or `enabled = false` the hook is inert
 *   (no EventSource opens, no requests fire).
 * - The hook **owns** the EventSource lifecycle: it tears down and
 *   re-opens whenever the set of IDs changes, and closes on unmount.
 * - The server emits a `done` event once all watched jobs are
 *   terminal — we honour it and stop reconnecting so an idle
 *   dashboard tab doesn't keep DB-polling forever.
 * - We compare jobIds by stable JSON-stringified sorted form so a
 *   parent that re-renders with the same logical IDs doesn't
 *   re-open the connection on every render.
 */
export function useJobEvents(
  jobIds: number[],
  options?: { enabled?: boolean }
): UseJobEventsResult {
  const enabled = options?.enabled !== false;

  // Stable key — change only when the *set* of IDs changes.
  const idsKey = enabled && jobIds.length > 0
    ? Array.from(new Set(jobIds))
        .filter((n) => Number.isInteger(n) && n > 0)
        .sort((a, b) => a - b)
        .join(",")
    : "";

  const [snapshots, setSnapshots] = useState<Map<number, JobLiveEvent>>(
    new Map()
  );
  const [status, setStatus] = useState<JobLiveStatus>(
    idsKey ? "connecting" : "idle"
  );
  const [lastUpdateAt, setLastUpdateAt] = useState<string | null>(null);

  // EventSource ref so we can force-close from the `done` handler.
  const esRef = useRef<EventSource | null>(null);

  useEffect(() => {
    // Drop any snapshot for an ID that's no longer watched — keeps
    // the map from leaking across mounts of long-lived components
    // (e.g. the jobs list page where the active set shrinks as
    // backups complete).
    if (!idsKey) {
      setSnapshots(new Map());
      setStatus("idle");
      return;
    }

    setStatus("connecting");
    const es = new EventSource(`/api/admin/job-events?jobIds=${idsKey}`);
    esRef.current = es;

    const onConnected = () => {
      setStatus("open");
    };

    const onSnapshot = (ev: MessageEvent) => {
      try {
        const payload = JSON.parse(ev.data) as {
          jobs: JobLiveEvent[];
          at: string;
        };
        setSnapshots((prev) => {
          // Build a fresh map so React picks up the change; but keep
          // any previous snapshot for IDs not present in this batch
          // (shouldn't happen — the server returns everything we
          // subscribed to — but be defensive against deleted rows).
          const next = new Map(prev);
          for (const job of payload.jobs) {
            next.set(job.id, job);
          }
          return next;
        });
        setLastUpdateAt(payload.at);
      } catch (err) {
        console.error("[useJobEvents] failed to parse snapshot:", err);
      }
    };

    const onDone = () => {
      // Server says all watched jobs are terminal. Close ourselves so
      // EventSource's auto-reconnect doesn't immediately rebuild the
      // stream — when the user opens a fresh tab with new active
      // jobs the parent will re-run this effect with new IDs.
      setStatus("closed");
      es.close();
    };

    const onError = (ev: Event) => {
      // EventSource auto-reconnects with exponential-ish backoff on
      // transient network errors; we just surface "error" in the UI
      // so the operator knows the stream is interrupted. No manual
      // close — let the browser retry.
      console.warn("[useJobEvents] EventSource error", ev);
      setStatus("error");
    };

    es.addEventListener("connected", onConnected);
    es.addEventListener("snapshot", onSnapshot as EventListener);
    es.addEventListener("done", onDone);
    es.addEventListener("error", onError);

    return () => {
      es.removeEventListener("connected", onConnected);
      es.removeEventListener("snapshot", onSnapshot as EventListener);
      es.removeEventListener("done", onDone);
      es.removeEventListener("error", onError);
      es.close();
      esRef.current = null;
    };
  }, [idsKey]);

  return { snapshots, status, lastUpdateAt };
}
