"use client";

import { useCallback, useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  XCircle,
  Search,
  Clock,
  Lock,
  RefreshCw,
  Upload,
  CheckCircle2,
  Ban,
  Hourglass,
  Radio,
  type LucideIcon,
} from "lucide-react";
import { cancelJobAction } from "@/actions/backups";
import { toast } from "sonner";
import { format, formatDistanceToNow } from "date-fns";
import { useRouter } from "next/navigation";
import { JobDetailDialog } from "./job-detail-dialog";
import {
  useJobEvents,
  type JobLiveEvent,
  type JobLiveStatus,
} from "@/hooks/use-job-events";

interface Job {
  id: number;
  job_id: string;
  server_name: string;
  project_label: string | null;
  agent_hostname: string | null;
  status: string;
  triggered_by: string;
  triggered_by_user_name: string | null;
  error_message: string | null;
  scheduled_for: string;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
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
  /** Phase E — populated once the agent has notified `/api/agent/backup-ready`. */
  local_ready_at: string | null;
  local_size_bytes: number | null;
  /** Phase E — set when the upload-permit dispatcher has issued `/v1/upload-now`. */
  upload_permit_sent_at: string | null;
  /**
   * Phase F — live upload-chunk pipeline data. Only present on rows
   * that the SSE feed has touched while the agent's chunked upload
   * was active. Lets the progress cell render a true byte-accurate
   * percentage instead of the coarse `progress_percent` reported by
   * the agent.
   */
  upload?: JobLiveEvent["upload"] | null;
}

const ACTIVE_JOB_STATUSES = new Set([
  "pending",
  "claimed",
  "running",
  "local_ready",
  "uploading",
]);

/**
 * Upper bound on how many jobs we'll subscribe to via SSE at once.
 * Mirrors `MAX_JOB_IDS` in `/api/admin/job-events/route.ts` — keeping
 * the cap on both sides makes the contract explicit and prevents the
 * server from silently dropping IDs the parent thought it was
 * watching.
 */
const MAX_LIVE_JOBS = 20;

/**
 * Overlay the live SSE snapshot on top of the SSR-rendered job row.
 * We only override fields the SSE feed actually owns — server name,
 * trigger info, etc. come from the initial server fetch and never
 * change for the lifetime of a job, so we keep the SSR values to
 * avoid flicker on the first frame.
 */
function mergeLive(job: Job, live: JobLiveEvent | undefined): Job {
  if (!live) return job;
  return {
    ...job,
    status: live.status,
    error_message: live.error_message,
    progress_state: live.progress_state,
    progress_percent: live.progress_percent,
    progress_current: live.progress_current,
    progress_message: live.progress_message,
    progress_updated_at: live.progress_updated_at,
    started_at: live.started_at,
    completed_at: live.completed_at,
    local_ready_at: live.local_ready_at,
    local_size_bytes: live.local_size_bytes,
    upload_permit_sent_at: live.upload_permit_sent_at,
    upload: live.upload,
  };
}

const progressLabels: Record<string, string> = {
  queued: "Queued",
  connecting: "Connecting to DB",
  dumping: "Dumping",
  compressing: "Compressing",
  local_ready: "Awaiting upload slot",
  uploading: "Uploading",
  done: "Finalising",
  error: "Reported error",
};

const statusColors: Record<string, string> = {
  pending: "outline",
  claimed: "secondary",
  running: "default",
  local_ready: "secondary",
  uploading: "default",
  completed: "default",
  failed: "destructive",
  cancelled: "secondary",
};

const statusIcons: Record<string, LucideIcon> = {
  pending: Clock,
  claimed: Lock,
  running: RefreshCw,
  local_ready: Hourglass,
  uploading: Upload,
  completed: CheckCircle2,
  failed: XCircle,
  cancelled: Ban,
};

const statusLabels: Record<string, string> = {
  local_ready: "local ready",
};

// Only the `running` status uses a spinner-shaped icon (RefreshCw)
// that's meant to rotate. The `uploading` icon is an up-arrow —
// spinning it looks like a rendering glitch — so it stays static and
// the dedicated progress bar / pulse conveys motion instead.
const spinningStatuses = new Set(["running"]);

export function JobsClient({ jobs }: { jobs: Job[] }) {
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [search, setSearch] = useState("");
  const [selectedJobId, setSelectedJobId] = useState<number | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const router = useRouter();

  // Phase F — subscribe to live updates for every row that was
  // *initially* in flight. SSE pushes fresh snapshots every 10 s
  // until each job reaches a terminal status, at which point the
  // stream auto-closes. We keep the initial subscription set so the
  // hook doesn't tear-down + rebuild whenever a row transitions
  // (the snapshots map retains the latest state anyway).
  //
  // Capped at MAX_LIVE_JOBS so an unusually busy dashboard doesn't
  // open a huge SSE payload — `jobs` already arrives sorted
  // `scheduled_for DESC`, so slicing keeps the freshest in-flight
  // rows, which is exactly what the operator is watching.
  const initialActiveJobIds = useMemo(
    () =>
      jobs
        .filter((j) => ACTIVE_JOB_STATUSES.has(j.status))
        .slice(0, MAX_LIVE_JOBS)
        .map((j) => j.id),
    // Stable across renders — only changes when the SSR data does.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );
  const { snapshots, status: liveStatus, lastUpdateAt } = useJobEvents(
    initialActiveJobIds
  );

  const liveJobs = useMemo(
    () => jobs.map((j) => mergeLive(j, snapshots.get(j.id))),
    [jobs, snapshots]
  );

  // Phase E — compute the FIFO upload-queue position for every
  // `local_ready` row still waiting for a permit. Sorting on
  // `local_ready_at` matches the SQL in
  // `getJobsReadyForUploadPermit`, so what the operator sees on
  // screen agrees with the order the dispatcher will pick.
  const uploadQueuePositions = (() => {
    const waiting = liveJobs
      .filter((j) => j.status === "local_ready" && !j.upload_permit_sent_at && j.local_ready_at)
      .sort(
        (a, b) =>
          new Date(a.local_ready_at as string).getTime() -
          new Date(b.local_ready_at as string).getTime()
      );
    const map = new Map<number, number>();
    waiting.forEach((j, i) => map.set(j.id, i + 1));
    return map;
  })();

  function openDetail(jobId: number) {
    setSelectedJobId(jobId);
    setDetailOpen(true);
  }

  // Stable identity so the dialog's data-fetch effect doesn't re-fire
  // every time the parent re-renders (which happens whenever a fresh
  // SSE snapshot lands, i.e. every few seconds while jobs are in
  // flight). Without this, the modal would briefly flash its loading
  // skeleton each tick — looked like the modal was momentarily
  // closing.
  const handleDetailOpenChange = useCallback((o: boolean) => {
    setDetailOpen(o);
    if (!o) setSelectedJobId(null);
  }, []);

  const filtered = liveJobs.filter((j) => {
    if (statusFilter !== "all" && j.status !== statusFilter) return false;
    if (search) {
      const term = search.toLowerCase();
      return (
        j.server_name?.toLowerCase().includes(term) ||
        j.project_label?.toLowerCase().includes(term) ||
        j.job_id.toLowerCase().includes(term)
      );
    }
    return true;
  });

  async function cancel(jobId: number) {
    const result = await cancelJobAction(jobId);
    if ("error" in result) {
      toast.error(result.error);
    } else {
      toast.success("Job cancelled");
      router.refresh();
    }
  }

  function formatDuration(start: string | null, end: string | null): string {
    if (!start) return "—";
    const s = new Date(start).getTime();
    const e = end ? new Date(end).getTime() : Date.now();
    const diff = Math.round((e - s) / 1000);
    if (diff < 60) return `${diff}s`;
    if (diff < 3600) return `${Math.floor(diff / 60)}m ${diff % 60}s`;
    return `${Math.floor(diff / 3600)}h ${Math.floor((diff % 3600) / 60)}m`;
  }

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Backup Jobs</h1>
          <p className="text-muted-foreground">
            View and manage backup job history
          </p>
        </div>
        {initialActiveJobIds.length > 0 && (
          <LiveIndicator
            status={liveStatus}
            lastUpdateAt={lastUpdateAt}
            watchedCount={initialActiveJobIds.length}
          />
        )}
      </div>

      <div className="flex items-center gap-3">
        <div className="relative max-w-xs flex-1">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            placeholder="Search jobs..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="pl-9"
          />
        </div>
        <Select value={statusFilter} onValueChange={(v) => v && setStatusFilter(v)}>
          <SelectTrigger className="w-[160px]">
            <SelectValue placeholder="Filter by status" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All Statuses</SelectItem>
            <SelectItem value="pending">Pending</SelectItem>
            <SelectItem value="claimed">Claimed</SelectItem>
            <SelectItem value="running">Running</SelectItem>
            <SelectItem value="local_ready">Local ready</SelectItem>
            <SelectItem value="uploading">Uploading</SelectItem>
            <SelectItem value="completed">Completed</SelectItem>
            <SelectItem value="failed">Failed</SelectItem>
            <SelectItem value="cancelled">Cancelled</SelectItem>
          </SelectContent>
        </Select>
        <span className="text-sm text-muted-foreground">
          {filtered.length} job(s)
        </span>
      </div>

      <JobDetailDialog
        jobId={selectedJobId}
        // Phase F — feed the parent's live snapshot straight into the
        // modal. The modal still does a one-shot fetch on open for the
        // full detail (backup row, delivery attempts, etc.), but every
        // field the SSE feed owns (status, progress, timestamps, …)
        // gets overlaid on top so the operator sees a real-time view
        // without the modal having to open its own EventSource.
        liveSnapshot={
          selectedJobId != null
            ? snapshots.get(selectedJobId) ?? null
            : null
        }
        open={detailOpen}
        onOpenChange={handleDetailOpenChange}
      />

      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Server</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Progress</TableHead>
              <TableHead>Trigger</TableHead>
              <TableHead>Scheduled</TableHead>
              <TableHead>Duration</TableHead>
              <TableHead>Error</TableHead>
              <TableHead className="w-[60px]">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {filtered.length === 0 ? (
              <TableRow>
                <TableCell colSpan={8} className="h-24 text-center">
                  No jobs found.
                </TableCell>
              </TableRow>
            ) : (
              filtered.map((job) => (
                <TableRow
                  key={job.id}
                  className="cursor-pointer hover:bg-muted/40"
                  onClick={() => openDetail(job.id)}
                >
                  <TableCell>
                    <div>
                      <span className="font-medium">{job.server_name}</span>
                      {job.project_label && (
                        <Badge variant="outline" className="ml-2 text-xs">
                          {job.project_label}
                        </Badge>
                      )}
                    </div>
                  </TableCell>
                  <TableCell>
                    <Badge
                      variant={statusColors[job.status] as "default" | "destructive" | "outline" | "secondary"}
                      className="inline-flex items-center gap-1"
                    >
                      {(() => {
                        const Icon = statusIcons[job.status];
                        if (!Icon) return null;
                        return (
                          <Icon
                            className={`h-3 w-3 ${spinningStatuses.has(job.status) ? "animate-spin" : ""}`}
                          />
                        );
                      })()}
                      {statusLabels[job.status] ?? job.status}
                    </Badge>
                  </TableCell>
                  <TableCell className="min-w-[180px]">
                    <ProgressCell
                      job={job}
                      queuePosition={uploadQueuePositions.get(job.id) ?? null}
                    />
                  </TableCell>
                  <TableCell>
                    <span className="text-sm capitalize">
                      {job.triggered_by.replace(/_/g, " ")}
                    </span>
                    {job.triggered_by_user_name && (
                      <span className="text-xs text-muted-foreground ml-1">
                        ({job.triggered_by_user_name})
                      </span>
                    )}
                  </TableCell>
                  <TableCell>
                    {format(new Date(job.scheduled_for), "MMM d, HH:mm")}
                  </TableCell>
                  <TableCell>
                    {formatDuration(job.started_at, job.completed_at)}
                  </TableCell>
                  <TableCell>
                    {job.error_message ? (
                      <span className="text-xs text-destructive line-clamp-1 max-w-[200px]" title={job.error_message}>
                        {job.error_message}
                      </span>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </TableCell>
                  <TableCell onClick={(e) => e.stopPropagation()}>
                    {["pending", "claimed", "local_ready"].includes(job.status) && (
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7"
                        onClick={(e) => {
                          e.stopPropagation();
                          cancel(job.id);
                        }}
                        title="Cancel Job"
                      >
                        <XCircle className="h-3.5 w-3.5 text-destructive" />
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

function ProgressCell({
  job,
  queuePosition,
}: {
  job: Job;
  queuePosition: number | null;
}) {
  // Only meaningful while a job is in motion. Once it's completed /
  // failed / cancelled, the Status column tells the whole story.
  const showLive = ["claimed", "running", "local_ready", "uploading"].includes(
    job.status
  );
  if (!showLive) {
    return <span className="text-muted-foreground">—</span>;
  }

  // Phase F — chunked upload in progress. The SSE feed already
  // computes byte-accurate percent on the server, so prefer that
  // over the agent's coarse `progress_percent` whenever it's
  // present. Falls through to the legacy progress block if the
  // upload row hasn't appeared in `backup_uploads` yet (e.g. the
  // agent has only just received the upload permit).
  if (job.status === "uploading" && job.upload) {
    return <UploadProgressCell upload={job.upload} totalSize={job.local_size_bytes} />;
  }

  // Phase E — `local_ready` rows are the most operator-relevant: the
  // zip is sitting on the agent's disk and the only thing standing
  // between completion and the operator is an open upload slot. Show
  // the queue position prominently so it's obvious nothing is "stuck",
  // just waiting its turn.
  if (job.status === "local_ready") {
    const sizeMb = job.local_size_bytes
      ? (job.local_size_bytes / (1024 * 1024)).toFixed(1)
      : null;
    return (
      <div className="space-y-1">
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium">
            {progressLabels.local_ready}
          </span>
          {queuePosition !== null && (
            <Badge variant="outline" className="text-[10px] px-1.5 py-0">
              queue #{queuePosition}
            </Badge>
          )}
        </div>
        {sizeMb && (
          <div className="text-[11px] text-muted-foreground">
            local zip {sizeMb} MB
          </div>
        )}
      </div>
    );
  }

  if (!job.progress_state) {
    return (
      <span className="text-xs text-muted-foreground">Awaiting agent…</span>
    );
  }

  const label = progressLabels[job.progress_state] ?? job.progress_state;
  const pct = job.progress_percent;

  return (
    <div className="space-y-1">
      <div className="flex items-center gap-2">
        <span className="text-xs font-medium">{label}</span>
        {pct !== null && pct !== undefined && (
          <span className="text-xs text-muted-foreground">{pct}%</span>
        )}
      </div>
      {pct !== null && pct !== undefined && (
        <div className="h-1.5 w-full rounded-full bg-muted overflow-hidden">
          <div
            className={
              job.progress_state === "error"
                ? "h-full bg-destructive"
                : "h-full bg-primary transition-[width]"
            }
            style={{ width: `${Math.max(0, Math.min(100, pct))}%` }}
          />
        </div>
      )}
      {job.progress_current && (
        <div
          className="text-[11px] text-muted-foreground line-clamp-1"
          title={job.progress_current}
        >
          {job.progress_current}
        </div>
      )}
    </div>
  );
}

/**
 * Live byte-accurate progress for a chunked upload, driven by the
 * SSE feed. The server pre-computes `percent` and `uploaded_bytes`
 * so we don't have to guard against divide-by-zero or stale
 * expected-size data here.
 */
function UploadProgressCell({
  upload,
  totalSize,
}: {
  upload: NonNullable<Job["upload"]>;
  totalSize: number | null;
}) {
  const totalBytes = upload.expected_size_bytes ?? totalSize ?? null;
  return (
    <div className="space-y-1 min-w-[200px]">
      <div className="flex items-center gap-2">
        <Upload className="h-3 w-3 text-primary animate-pulse" />
        <span className="text-xs font-medium">{progressLabels.uploading}</span>
        <span className="text-xs text-muted-foreground tabular-nums">
          {upload.percent}%
        </span>
      </div>
      <div className="h-1.5 w-full rounded-full bg-muted overflow-hidden">
        <div
          className="h-full bg-primary transition-[width]"
          style={{ width: `${Math.max(0, Math.min(100, upload.percent))}%` }}
        />
      </div>
      <div className="text-[11px] text-muted-foreground tabular-nums">
        {upload.uploaded_bytes != null && totalBytes != null ? (
          <>
            {formatBytes(upload.uploaded_bytes)} /{" "}
            {formatBytes(totalBytes)}
          </>
        ) : (
          <>
            {upload.received_chunks} / {upload.total_chunks} chunks
          </>
        )}
      </div>
    </div>
  );
}

function formatBytes(bytes: number): string {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(
    units.length - 1,
    Math.floor(Math.log(bytes) / Math.log(1024))
  );
  return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${units[i]}`;
}

/**
 * Small chip in the page header that tells the operator the live
 * feed is healthy. Driven entirely by the EventSource lifecycle —
 * 'open' = receiving snapshots, 'connecting' = handshake in flight,
 * 'error' = browser is auto-reconnecting, 'closed' = every watched
 * job hit a terminal status (the stream auto-closed).
 */
function LiveIndicator({
  status,
  lastUpdateAt,
  watchedCount,
}: {
  status: JobLiveStatus;
  lastUpdateAt: string | null;
  watchedCount: number;
}) {
  const variantByStatus: Record<JobLiveStatus, string> = {
    idle: "bg-muted-foreground/40",
    connecting: "bg-amber-500 animate-pulse",
    open: "bg-emerald-500 animate-pulse",
    closed: "bg-muted-foreground/40",
    error: "bg-destructive",
  };
  const labelByStatus: Record<JobLiveStatus, string> = {
    idle: "Idle",
    connecting: "Connecting…",
    open: "Live",
    closed: "Finished",
    error: "Reconnecting…",
  };

  return (
    <div className="inline-flex items-center gap-2 rounded-md border bg-muted/30 px-2.5 py-1.5 text-xs">
      <Radio className="h-3.5 w-3.5 text-muted-foreground" />
      <span className={`inline-block h-2 w-2 rounded-full ${variantByStatus[status]}`} />
      <span className="font-medium">{labelByStatus[status]}</span>
      <span className="text-muted-foreground">
        · {watchedCount} active
      </span>
      {lastUpdateAt && status === "open" && (
        <span className="text-muted-foreground">
          · updated {formatDistanceToNow(new Date(lastUpdateAt), { addSuffix: true })}
        </span>
      )}
    </div>
  );
}
