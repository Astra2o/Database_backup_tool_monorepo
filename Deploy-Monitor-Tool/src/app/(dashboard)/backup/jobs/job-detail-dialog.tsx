"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import {
  AlertCircle,
  AlertTriangle,
  Archive,
  Ban,
  CheckCircle2,
  Clock,
  HardDrive,
  Hash,
  Loader2,
  Mail,
  MailWarning,
  RefreshCw,
  ServerIcon,
  ShieldCheck,
  Truck,
  XCircle,
  type LucideIcon,
} from "lucide-react";
import { getJobDetailAction } from "@/actions/backups";
import { format } from "date-fns";
import { toast } from "sonner";
import type { JobLiveEvent } from "@/hooks/use-job-events";

interface JobLike {
  id: number;
  server_id: number;
  job_id: string;
  status: string;
  triggered_by: string;
  triggered_by_user_name: string | null;
  error_message: string | null;
  scheduled_for: string;
  started_at: string | null;
  completed_at: string | null;
  claimed_at: string | null;
  created_at: string;
  dispatch_attempts: number;
  last_dispatch_at: string | null;
  progress_state: string | null;
  progress_percent: number | null;
  progress_current: string | null;
  progress_message: string | null;
  progress_updated_at: string | null;
  alert_email_sent_at: string | null;
  /**
   * Phase F — live chunked-upload pipeline, overlaid from the SSE
   * snapshot while an upload is in flight. Absent on the one-shot
   * `getJobDetailAction` payload, so both are optional.
   */
  local_size_bytes?: number | null;
  upload?: JobLiveEvent["upload"] | null;
}

interface BackupLike {
  id: number;
  backup_id: string;
  file_name: string;
  file_size: number;
  sha256: string | null;
  status: string;
  partial_reason: string | null;
  alert_email_sent: boolean;
  created_at: string;
  collector_machine_name?: string;
}

interface DeliveryAttemptLike {
  id: number;
  attempt_no: number;
  status: string;
  notified_at: string;
  responded_at: string | null;
  error_message: string | null;
  collector_machine_name?: string;
}

interface ConnectorDownloadLike {
  id: number;
  collector_id: number;
  state: string;
  downloaded_at: string | null;
  bytes_downloaded: number | null;
  sha256_verified: 0 | 1 | null;
  collector_machine_name?: string;
}

interface JobDetailData {
  job: JobLike & {
    server_name?: string;
    project_label?: string;
    agent_hostname?: string;
  };
  backup: BackupLike | null;
  connectorDownloads: ConnectorDownloadLike[];
  deliveryAttempts: DeliveryAttemptLike[];
}

const MAX_DISPATCH_ATTEMPTS = 3;

type AttemptKind = "failed" | "completed" | "in_progress" | "pending" | "cancelled";

interface AttemptEntry {
  index: number;
  kind: AttemptKind;
  /** When this attempt was made (best-effort — we only persist the latest). */
  at: string | null;
  /** Headline shown in the row. */
  headline: string;
  /** Optional secondary detail (error text, progress hint, etc.). */
  detail?: string | null;
  /** True for the *last* / current attempt — that one renders the full
   * success-card or error-card details inline. */
  isFinal: boolean;
}

/**
 * Build the per-attempt timeline for a single job from its
 * `dispatch_attempts` counter + terminal status. Only earlier attempts
 * that we *know* must have failed get rendered with "no detail
 * retained" — Monitool only persists the latest dispatch error and the
 * agent's final outcome, so we never invent data for the others.
 */
function buildAttemptTimeline(job: JobLike): AttemptEntry[] {
  const total = Math.max(0, job.dispatch_attempts || 0);
  const entries: AttemptEntry[] = [];

  // No dispatch has happened yet — surface a single "awaiting" row so the
  // operator knows the job is queued, not silently broken.
  if (total === 0) {
    if (job.status === "cancelled") {
      entries.push({
        index: 1,
        kind: "cancelled",
        at: job.completed_at,
        headline: "Cancelled before first dispatch",
        isFinal: true,
      });
    } else {
      entries.push({
        index: 1,
        kind: "pending",
        at: null,
        headline: "Awaiting first dispatch",
        detail: "Monitool has not pushed this job to the agent yet.",
        isFinal: true,
      });
    }
    return entries;
  }

  // Earlier attempts (all of these *must* have failed, otherwise the job
  // would already be claimed/running/done after that attempt).
  for (let i = 1; i < total; i++) {
    entries.push({
      index: i,
      kind: "failed",
      at: null,
      headline: "Dispatch failed",
      detail: "Earlier attempt — Monitool retains only the most recent error.",
      isFinal: false,
    });
  }

  // The final / current attempt — this is where we have real data.
  const finalIdx = total;
  if (job.status === "completed") {
    entries.push({
      index: finalIdx,
      kind: "completed",
      at: job.completed_at,
      headline: "Backup completed successfully",
      detail: null,
      isFinal: true,
    });
  } else if (job.status === "failed") {
    entries.push({
      index: finalIdx,
      kind: "failed",
      at: job.completed_at || job.last_dispatch_at,
      headline: "All dispatches exhausted",
      detail: job.error_message,
      isFinal: true,
    });
  } else if (job.status === "cancelled") {
    entries.push({
      index: finalIdx,
      kind: "cancelled",
      at: job.completed_at,
      headline: "Cancelled",
      detail: job.error_message,
      isFinal: true,
    });
  } else if (
    job.status === "claimed" ||
    job.status === "running" ||
    job.status === "local_ready" ||
    job.status === "uploading"
  ) {
    entries.push({
      index: finalIdx,
      kind: "in_progress",
      at: job.last_dispatch_at || job.started_at,
      headline: "Dispatched — backup in progress",
      detail:
        job.progress_current ||
        job.progress_message ||
        "Agent has accepted the job and is running the backup.",
      isFinal: true,
    });
  } else {
    // status === 'pending' but dispatch_attempts > 0 — push happened but
    // the agent rejected/was unreachable. Cooldown is ticking before the
    // next attempt.
    const cap = total >= MAX_DISPATCH_ATTEMPTS;
    entries.push({
      index: finalIdx,
      kind: cap ? "failed" : "pending",
      at: job.last_dispatch_at,
      headline: cap
        ? "Dispatch failed"
        : `Dispatch failed — retry queued (${total}/${MAX_DISPATCH_ATTEMPTS})`,
      detail: job.error_message,
      isFinal: true,
    });
  }

  return entries;
}

const statusVariants: Record<
  string,
  "default" | "destructive" | "outline" | "secondary"
> = {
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
  claimed: Clock,
  running: RefreshCw,
  local_ready: Clock,
  uploading: Truck,
  completed: CheckCircle2,
  failed: XCircle,
  cancelled: Ban,
};

const progressOrder = [
  "queued",
  "connecting",
  "dumping",
  "compressing",
  "local_ready",
  "uploading",
  "done",
] as const;

const progressLabels: Record<string, string> = {
  queued: "Queued",
  connecting: "Connecting to DB",
  dumping: "Dumping",
  compressing: "Compressing",
  local_ready: "Awaiting upload slot",
  uploading: "Uploading",
  done: "Finalised",
  error: "Reported error",
};

const deliveryStatusVariants: Record<
  string,
  "default" | "destructive" | "outline" | "secondary"
> = {
  notified: "outline",
  timeout: "destructive",
  failed: "destructive",
  succeeded: "default",
};

function formatBytes(bytes: number): string {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(2)} ${units[i]}`;
}

function fmtDateTime(value: string | null | undefined): string {
  if (!value) return "—";
  return format(new Date(value), "MMM d, yyyy HH:mm:ss");
}

function durationBetween(
  start: string | null | undefined,
  end: string | null | undefined
): string {
  if (!start || !end) return "—";
  const s = new Date(start).getTime();
  const e = new Date(end).getTime();
  const diff = Math.round((e - s) / 1000);
  if (diff < 0) return "—";
  if (diff < 60) return `${diff}s`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ${diff % 60}s`;
  return `${Math.floor(diff / 3600)}h ${Math.floor((diff % 3600) / 60)}m`;
}

function ordinalSuffix(n: number): string {
  const v = n % 100;
  if (v >= 11 && v <= 13) return `${n}th`;
  switch (n % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
}

/**
 * Overlay the parent's SSE snapshot on top of the one-shot
 * `getJobDetailAction` payload. The action returns the full picture
 * (job + backup + delivery attempts), but the moment the modal opens
 * the job row can keep moving — without this overlay, status,
 * progress and timestamps would freeze at whatever they were when the
 * action ran. Anything the SSE feed doesn't own (backup row, delivery
 * attempts, alert email stamp, created_at, triggered_by_user_name)
 * stays exactly as the action returned it.
 */
function applyLiveSnapshot(
  base: JobDetailData,
  live: JobLiveEvent | null | undefined
): JobDetailData {
  if (!live) return base;
  return {
    ...base,
    job: {
      ...base.job,
      status: live.status,
      error_message: live.error_message,
      dispatch_attempts: live.dispatch_attempts,
      last_dispatch_at: live.last_dispatch_at,
      progress_state: live.progress_state,
      progress_percent: live.progress_percent,
      progress_current: live.progress_current,
      progress_message: live.progress_message,
      progress_updated_at: live.progress_updated_at,
      claimed_at: live.claimed_at,
      started_at: live.started_at,
      completed_at: live.completed_at,
      local_size_bytes: live.local_size_bytes,
      upload: live.upload,
      server_name: live.server_name ?? base.job.server_name,
      project_label: live.project_label ?? base.job.project_label,
      agent_hostname: live.agent_hostname ?? base.job.agent_hostname,
    },
  };
}

export function JobDetailDialog({
  jobId,
  open,
  onOpenChange,
  liveSnapshot,
}: {
  jobId: number | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * Latest SSE snapshot for this job, owned by the parent's
   * `useJobEvents` subscription. When provided, the live fields
   * (status, progress, timestamps, etc.) override the one-shot fetch
   * so the modal updates in real-time without opening its own stream.
   */
  liveSnapshot?: JobLiveEvent | null;
}) {
  const [data, setData] = useState<JobDetailData | null>(null);
  const [loading, setLoading] = useState(false);

  // Latest onOpenChange in a ref so the fetch effect can call it on
  // error without needing to depend on the prop identity. The parent
  // re-renders frequently (every SSE snapshot), so depending on the
  // callback directly used to retrigger this effect and flash the
  // loading skeleton ~once per tick.
  const onOpenChangeRef = useRef(onOpenChange);
  useEffect(() => {
    onOpenChangeRef.current = onOpenChange;
  }, [onOpenChange]);

  useEffect(() => {
    if (!open || jobId == null) return;
    let cancelled = false;
    setData(null);
    setLoading(true);
    getJobDetailAction(jobId)
      .then((r) => {
        if (cancelled) return;
        if ("error" in r) {
          toast.error(r.error);
          onOpenChangeRef.current(false);
        } else {
          // The action ships data through `JSON.parse(JSON.stringify(...))`, so
          // mysql2 `Date` objects arrive as ISO strings and missing optional
          // keys are dropped. The action's declared `JobDetail` return type
          // still reflects the in-memory DB-row shape (Date fields,
          // `triggered_by_user_name?: string`), which is structurally
          // incompatible with the serialised shape this component consumes.
          // Cast at this exact wire boundary instead of polluting the shared
          // query type or the local model with both shapes.
          setData(r.data as unknown as JobDetailData);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [jobId, open]);

  // Recompute on every snapshot tick — the parent's `snapshots` map
  // changes reference whenever a new SSE frame lands, so this memo
  // refreshes naturally without an extra useEffect.
  const liveData = useMemo(
    () => (data ? applyLiveSnapshot(data, liveSnapshot) : null),
    [data, liveSnapshot]
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl sm:max-w-3xl max-h-[90vh] overflow-y-auto p-0">
        <div className="p-5 pb-3">
          <DialogHeader>
            <DialogTitle className="text-lg">
              {liveData ? (
                <span className="flex items-center gap-2 flex-wrap">
                  <ServerIcon className="h-4 w-4 text-muted-foreground" />
                  {liveData.job.server_name ||
                    `Server #${liveData.job.server_id}`}
                  {liveData.job.project_label && (
                    <Badge variant="outline" className="text-xs">
                      {liveData.job.project_label}
                    </Badge>
                  )}
                  <StatusBadge status={liveData.job.status} />
                </span>
              ) : (
                "Job Detail"
              )}
            </DialogTitle>
            <DialogDescription>
              {liveData ? (
                <span className="font-mono text-[11px] break-all">
                  {liveData.job.job_id}
                </span>
              ) : (
                "Loading backup job detail…"
              )}
            </DialogDescription>
          </DialogHeader>
        </div>

        {loading || !liveData ? (
          <div className="px-5 pb-5 space-y-3">
            <Skeleton className="h-20 w-full" />
            <Skeleton className="h-32 w-full" />
            <Skeleton className="h-24 w-full" />
          </div>
        ) : (
          <div className="px-5 pb-5 space-y-5">
            <OverviewSection data={liveData} />
            <Separator />
            <ProgressSection job={liveData.job} />
            <Separator />
            <AttemptsTimelineSection
              job={liveData.job}
              backup={liveData.backup}
            />
            {liveData.connectorDownloads.length > 0 && (
              <>
                <Separator />
                <ConnectorDownloadsSection
                  downloads={liveData.connectorDownloads}
                />
              </>
            )}
            {liveData.deliveryAttempts.length > 0 && (
              <>
                <Separator />
                <DeliverySection attempts={liveData.deliveryAttempts} />
              </>
            )}
            <Separator />
            <EmailSection job={liveData.job} backup={liveData.backup} />
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function StatusBadge({ status }: { status: string }) {
  const Icon = statusIcons[status];
  return (
    <Badge
      variant={statusVariants[status] || "outline"}
      className="inline-flex items-center gap-1 capitalize"
    >
      {Icon && (
        <Icon
          className={`h-3 w-3 ${status === "running" ? "animate-spin" : ""}`}
        />
      )}
      {status}
    </Badge>
  );
}

function OverviewSection({ data }: { data: JobDetailData }) {
  const { job } = data;
  return (
    <div className="grid grid-cols-2 gap-x-6 gap-y-2 text-sm">
      <Field label="Agent" value={job.agent_hostname || "—"} />
      <Field
        label="Trigger"
        value={
          <span className="capitalize">
            {job.triggered_by.replace(/_/g, " ")}
            {job.triggered_by_user_name && (
              <span className="text-muted-foreground ml-1">
                ({job.triggered_by_user_name})
              </span>
            )}
          </span>
        }
      />
      <Field label="Scheduled" value={fmtDateTime(job.scheduled_for)} />
      <Field label="Created" value={fmtDateTime(job.created_at)} />
      <Field label="Started" value={fmtDateTime(job.started_at)} />
      <Field label="Completed" value={fmtDateTime(job.completed_at)} />
      <Field
        label="Duration"
        value={durationBetween(job.started_at, job.completed_at)}
      />
      <Field
        label="Dispatch Attempts"
        value={
          <span>
            {job.dispatch_attempts} / 3
            {job.last_dispatch_at && (
              <span className="text-muted-foreground ml-1">
                (last {fmtDateTime(job.last_dispatch_at)})
              </span>
            )}
          </span>
        }
      />
    </div>
  );
}

function Field({
  label,
  value,
}: {
  label: string;
  value: React.ReactNode;
}) {
  return (
    <div className="space-y-0.5">
      <div className="text-[10px] uppercase tracking-wide text-muted-foreground">
        {label}
      </div>
      <div className="text-sm">{value}</div>
    </div>
  );
}

function ProgressSection({ job }: { job: JobLike }) {
  const currentIdx = job.progress_state
    ? progressOrder.indexOf(
        job.progress_state as (typeof progressOrder)[number]
      )
    : -1;
  const errored = job.progress_state === "error" || job.status === "failed";

  return (
    <section className="space-y-3">
      <SectionHeading
        icon={RefreshCw}
        title="Progress Pipeline"
        right={
          job.progress_updated_at ? (
            <span className="text-xs text-muted-foreground">
              Updated {fmtDateTime(job.progress_updated_at)}
            </span>
          ) : null
        }
      />
      <ol className="grid grid-cols-2 sm:grid-cols-3 gap-2">
        {progressOrder.map((state, idx) => {
          const reached = currentIdx >= idx;
          const isCurrent = currentIdx === idx && !errored;
          return (
            <li
              key={state}
              className={`flex items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs ${
                isCurrent
                  ? "border-primary/40 bg-primary/5"
                  : reached
                    ? "border-emerald-500/30 bg-emerald-500/5"
                    : "border-border bg-muted/40 text-muted-foreground"
              }`}
            >
              {reached ? (
                <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />
              ) : (
                <Clock className="h-3.5 w-3.5" />
              )}
              <span>{progressLabels[state]}</span>
            </li>
          );
        })}
      </ol>
      {job.status === "uploading" && job.upload && (
        <UploadProgressBlock
          upload={job.upload}
          totalSize={job.local_size_bytes ?? null}
        />
      )}
      {job.progress_current && (
        <div className="text-xs text-muted-foreground">
          Currently working on:{" "}
          <span className="font-mono text-foreground">
            {job.progress_current}
          </span>
          {job.progress_percent != null && (
            <span className="ml-2">({job.progress_percent}%)</span>
          )}
        </div>
      )}
    </section>
  );
}

/**
 * Byte-accurate chunked-upload progress for the modal — mirrors the
 * jobs-table `UploadProgressCell` so the operator sees the same
 * percent / chunk-count / byte totals whether they're scanning the
 * table or have the detail dialog open. Driven by the SSE `upload`
 * snapshot the parent overlays onto the job row.
 */
function UploadProgressBlock({
  upload,
  totalSize,
}: {
  upload: NonNullable<JobLike["upload"]>;
  totalSize: number | null;
}) {
  const totalBytes = upload.expected_size_bytes ?? totalSize ?? null;
  const pct = Math.max(0, Math.min(100, upload.percent));
  return (
    <div className="rounded-md border border-primary/30 bg-primary/5 p-3 space-y-2">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="inline-flex items-center gap-1.5 font-medium text-primary">
          <Truck className="h-3.5 w-3.5" />
          Uploading to Monitool
        </span>
        <span className="tabular-nums text-muted-foreground">
          {upload.percent}%
        </span>
      </div>
      <div className="h-2 w-full rounded-full bg-muted overflow-hidden">
        <div
          className="h-full bg-primary transition-[width]"
          style={{ width: `${pct}%` }}
        />
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground tabular-nums">
        <span>
          Chunks:{" "}
          <span className="text-foreground">
            {upload.received_chunks} / {upload.total_chunks}
          </span>
        </span>
        {upload.uploaded_bytes != null && totalBytes != null && (
          <span>
            Bytes:{" "}
            <span className="text-foreground">
              {formatBytes(upload.uploaded_bytes)} / {formatBytes(totalBytes)}
            </span>
          </span>
        )}
        {upload.updated_at && (
          <span>Updated {fmtDateTime(upload.updated_at)}</span>
        )}
      </div>
    </div>
  );
}

function AttemptsTimelineSection({
  job,
  backup,
}: {
  job: JobLike;
  backup: BackupLike | null;
}) {
  const entries = buildAttemptTimeline(job);

  return (
    <section className="space-y-2">
      <SectionHeading
        icon={RefreshCw}
        title={`Dispatch Attempts (${entries.length}/${MAX_DISPATCH_ATTEMPTS})`}
      />
      <div className="text-[11px] text-muted-foreground">
        Monitool retries each backup up to {MAX_DISPATCH_ATTEMPTS} times before
        giving up. Earlier attempts only retain a summary — the most recent
        error and the final outcome are recorded in full.
      </div>
      <ol className="space-y-2">
        {entries.map((entry) => (
          <AttemptRow
            key={entry.index}
            entry={entry}
            job={job}
            backup={backup}
          />
        ))}
      </ol>
    </section>
  );
}

function AttemptRow({
  entry,
  job,
  backup,
}: {
  entry: AttemptEntry;
  job: JobLike;
  backup: BackupLike | null;
}) {
  const tone = attemptTone(entry.kind);
  const Icon = attemptIcon(entry.kind);

  return (
    <li
      className={`relative pl-9 pr-3 py-2.5 rounded-md border ${tone.container}`}
    >
      <span
        className={`absolute left-2 top-2.5 inline-flex h-5 w-5 items-center justify-center rounded-full text-[10px] font-semibold ${tone.badge}`}
      >
        {entry.index}
      </span>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="font-semibold">{ordinalSuffix(entry.index)} attempt</span>
        <Badge
          variant={tone.badgeVariant}
          className="inline-flex items-center gap-1 capitalize"
        >
          <Icon
            className={`h-3 w-3 ${
              entry.kind === "in_progress" ? "animate-spin" : ""
            }`}
          />
          {attemptLabel(entry.kind)}
        </Badge>
        {entry.at && (
          <span className="text-[11px] text-muted-foreground">
            {fmtDateTime(entry.at)}
          </span>
        )}
      </div>
      <div className="mt-1 text-xs">{entry.headline}</div>

      {/* Earlier-attempt note */}
      {!entry.isFinal && entry.detail && (
        <div className="mt-1 text-[11px] text-muted-foreground">
          {entry.detail}
        </div>
      )}

      {/* Final attempt expanded card */}
      {entry.isFinal && entry.kind === "completed" && (
        <SuccessCard backup={backup} job={job} />
      )}
      {entry.isFinal &&
        (entry.kind === "failed" || entry.kind === "cancelled") && (
          <FailureCard
            detail={entry.detail}
            progressMessage={job.progress_message}
            kind={entry.kind}
          />
        )}
      {entry.isFinal && entry.kind === "in_progress" && (
        <InProgressCard
          detail={entry.detail}
          percent={job.progress_percent}
          progressMessage={job.progress_message}
        />
      )}
      {entry.isFinal && entry.kind === "pending" && entry.detail && (
        <div className="mt-2 rounded-md border border-amber-500/30 bg-amber-500/5 p-2 text-[11px] text-amber-800 dark:text-amber-200">
          {entry.detail}
        </div>
      )}
    </li>
  );
}

function SuccessCard({
  backup,
  job,
}: {
  backup: BackupLike | null;
  job: JobLike;
}) {
  // A success row without a backup file is unusual but possible (e.g. the
  // job was marked completed manually). Show a soft note rather than the
  // file card so we don't pretend to have data we don't.
  if (!backup) {
    return (
      <div className="mt-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-800 dark:text-emerald-200">
        Job marked completed but no backup file is recorded against it yet.
        {job.completed_at && (
          <div className="mt-1 text-[11px] text-emerald-700 dark:text-emerald-300">
            Completed {fmtDateTime(job.completed_at)}
          </div>
        )}
      </div>
    );
  }

  const isPartial = backup.status === "partial";

  return (
    <div
      className={`mt-2 rounded-md border p-3 space-y-2 ${
        isPartial
          ? "border-amber-500/30 bg-amber-500/5"
          : "border-emerald-500/30 bg-emerald-500/5"
      }`}
    >
      <div className="flex items-center gap-2 flex-wrap text-xs">
        <Badge
          variant={isPartial ? "secondary" : "default"}
          className="inline-flex items-center gap-1 capitalize"
        >
          {isPartial ? (
            <AlertCircle className="h-3 w-3" />
          ) : (
            <CheckCircle2 className="h-3 w-3" />
          )}
          {backup.status}
        </Badge>
        <Archive className="h-3.5 w-3.5 text-muted-foreground" />
        <span className="font-mono break-all">{backup.file_name}</span>
      </div>
      <div className="grid grid-cols-2 gap-x-6 gap-y-1 text-[11px]">
        <span className="flex items-center gap-1.5 text-muted-foreground">
          <HardDrive className="h-3 w-3" />
          <span className="text-foreground">
            {formatBytes(backup.file_size)}
          </span>
        </span>
        {backup.sha256 && (
          <span className="flex items-center gap-1.5 text-muted-foreground min-w-0">
            <Hash className="h-3 w-3 shrink-0" />
            <span
              className="font-mono text-foreground truncate"
              title={backup.sha256}
            >
              {backup.sha256.slice(0, 16)}…
            </span>
          </span>
        )}
        <span className="text-muted-foreground">
          Created:{" "}
          <span className="text-foreground">
            {fmtDateTime(backup.created_at)}
          </span>
        </span>
        {backup.collector_machine_name && (
          <span className="text-muted-foreground">
            Collector:{" "}
            <span className="text-foreground">
              {backup.collector_machine_name}
            </span>
          </span>
        )}
      </div>
      {backup.partial_reason && (
        <div className="rounded-md border border-amber-500/30 bg-amber-500/10 p-2 text-[11px]">
          <div className="text-[10px] uppercase tracking-wide text-amber-700 dark:text-amber-400 mb-1">
            Partial reason
          </div>
          <pre className="whitespace-pre-wrap font-mono text-amber-900 dark:text-amber-200">
            {backup.partial_reason}
          </pre>
        </div>
      )}
    </div>
  );
}

function FailureCard({
  detail,
  progressMessage,
  kind,
}: {
  detail: string | null | undefined;
  progressMessage: string | null;
  kind: AttemptKind;
}) {
  return (
    <div className="mt-2 rounded-md border border-destructive/30 bg-destructive/5 p-3 space-y-2 text-xs">
      <div className="flex items-center gap-1.5 text-destructive font-medium">
        <AlertTriangle className="h-3.5 w-3.5" />
        {kind === "cancelled" ? "Cancellation detail" : "Error detail"}
      </div>
      {detail ? (
        <pre className="whitespace-pre-wrap font-mono text-destructive">
          {detail}
        </pre>
      ) : (
        <div className="text-muted-foreground italic">
          No error message was recorded.
        </div>
      )}
      {progressMessage && progressMessage !== detail && (
        <div className="rounded-md border bg-background/60 p-2">
          <div className="text-[10px] uppercase tracking-wide text-muted-foreground mb-1">
            Last agent message
          </div>
          <pre className="whitespace-pre-wrap font-mono text-foreground">
            {progressMessage}
          </pre>
        </div>
      )}
    </div>
  );
}

function InProgressCard({
  detail,
  percent,
  progressMessage,
}: {
  detail: string | null | undefined;
  percent: number | null;
  progressMessage: string | null;
}) {
  return (
    <div className="mt-2 rounded-md border border-primary/30 bg-primary/5 p-3 space-y-2 text-xs">
      <div className="flex items-center gap-1.5 text-primary font-medium">
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
        Backup in progress
        {percent != null && (
          <span className="ml-1 text-muted-foreground">({percent}%)</span>
        )}
      </div>
      {detail && <div className="text-foreground">{detail}</div>}
      {progressMessage && progressMessage !== detail && (
        <div className="text-[11px] text-muted-foreground">
          {progressMessage}
        </div>
      )}
    </div>
  );
}

function attemptTone(kind: AttemptKind): {
  container: string;
  badge: string;
  badgeVariant: "default" | "destructive" | "outline" | "secondary";
} {
  switch (kind) {
    case "completed":
      return {
        container: "border-emerald-500/30 bg-emerald-500/5",
        badge: "bg-emerald-500 text-white",
        badgeVariant: "default",
      };
    case "failed":
      return {
        container: "border-destructive/30 bg-destructive/5",
        badge: "bg-destructive text-destructive-foreground",
        badgeVariant: "destructive",
      };
    case "cancelled":
      return {
        container: "border-muted-foreground/30 bg-muted/40",
        badge: "bg-muted-foreground text-background",
        badgeVariant: "secondary",
      };
    case "in_progress":
      return {
        container: "border-primary/30 bg-primary/5",
        badge: "bg-primary text-primary-foreground",
        badgeVariant: "default",
      };
    case "pending":
    default:
      return {
        container: "border-amber-500/30 bg-amber-500/5",
        badge: "bg-amber-500 text-white",
        badgeVariant: "outline",
      };
  }
}

function attemptIcon(kind: AttemptKind): LucideIcon {
  switch (kind) {
    case "completed":
      return CheckCircle2;
    case "failed":
      return XCircle;
    case "cancelled":
      return Ban;
    case "in_progress":
      return RefreshCw;
    case "pending":
    default:
      return Clock;
  }
}

function attemptLabel(kind: AttemptKind): string {
  switch (kind) {
    case "completed":
      return "success";
    case "failed":
      return "error";
    case "cancelled":
      return "cancelled";
    case "in_progress":
      return "running";
    case "pending":
    default:
      return "pending";
  }
}

function fmtDownloadDate(value: string | null | undefined): string {
  if (!value) return "—";
  return format(new Date(value), "dd MMM yyyy, HH:mm");
}

function ConnectorDownloadsSection({
  downloads,
}: {
  downloads: ConnectorDownloadLike[];
}) {
  return (
    <section className="space-y-2">
      <SectionHeading icon={Truck} title="Connector Downloads" />
      <div className="rounded-md border overflow-hidden">
        <table className="w-full text-xs">
          <thead className="bg-muted/50">
            <tr className="text-left">
              <th className="px-2 py-1.5 font-medium">Connector</th>
              <th className="px-2 py-1.5 font-medium">Downloaded</th>
              <th className="px-2 py-1.5 font-medium">Size</th>
              <th className="px-2 py-1.5 font-medium">SHA verified</th>
            </tr>
          </thead>
          <tbody>
            {downloads.map((d) => (
              <tr key={d.id} className="border-t">
                <td className="px-2 py-1.5">
                  {d.collector_machine_name || "—"}
                </td>
                <td className="px-2 py-1.5 text-muted-foreground">
                  {fmtDownloadDate(d.downloaded_at)}
                </td>
                <td className="px-2 py-1.5 text-muted-foreground">
                  {d.bytes_downloaded != null
                    ? `${(d.bytes_downloaded / (1024 * 1024)).toFixed(1)} MB`
                    : "—"}
                </td>
                <td className="px-2 py-1.5">
                  {d.sha256_verified === 1 ? (
                    <Badge variant="default">Yes</Badge>
                  ) : d.sha256_verified === 0 ? (
                    <Badge variant="destructive">Mismatch</Badge>
                  ) : (
                    <span className="text-muted-foreground">—</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function DeliverySection({ attempts }: { attempts: DeliveryAttemptLike[] }) {
  return (
    <section className="space-y-2">
      <SectionHeading icon={Truck} title="Collector Delivery Attempts" />
      <div className="rounded-md border overflow-hidden">
        <table className="w-full text-xs">
          <thead className="bg-muted/50">
            <tr className="text-left">
              <th className="px-2 py-1.5 font-medium">#</th>
              <th className="px-2 py-1.5 font-medium">Collector</th>
              <th className="px-2 py-1.5 font-medium">Status</th>
              <th className="px-2 py-1.5 font-medium">Notified</th>
              <th className="px-2 py-1.5 font-medium">Responded</th>
            </tr>
          </thead>
          <tbody>
            {attempts.map((a) => (
              <tr key={a.id} className="border-t">
                <td className="px-2 py-1.5">{a.attempt_no}</td>
                <td className="px-2 py-1.5">
                  {a.collector_machine_name || "—"}
                </td>
                <td className="px-2 py-1.5">
                  <Badge
                    variant={deliveryStatusVariants[a.status] || "outline"}
                    className="capitalize"
                  >
                    {a.status}
                  </Badge>
                </td>
                <td className="px-2 py-1.5 text-muted-foreground">
                  {fmtDateTime(a.notified_at)}
                </td>
                <td className="px-2 py-1.5 text-muted-foreground">
                  {fmtDateTime(a.responded_at)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function EmailSection({
  job,
  backup,
}: {
  job: JobLike;
  backup: BackupLike | null;
}) {
  const sentJobAlertAt = job.alert_email_sent_at;
  const sentDelivery = backup?.alert_email_sent;
  const isFailed = job.status === "failed";
  const isPartial = backup?.status === "partial";

  // Build a chronological list of email-trigger events we know about.
  const events: {
    label: string;
    when: string | null;
    tone: "success" | "warn" | "muted";
    note?: string;
  }[] = [];

  if (sentJobAlertAt) {
    events.push({
      label: "Job-failure alert email",
      when: sentJobAlertAt,
      tone: "warn",
      note: "Sent to configured backup alert recipients.",
    });
  } else if (isFailed) {
    events.push({
      label: "Job-failure alert email",
      when: null,
      tone: "muted",
      note: "Job is failed but no alert send has been recorded yet.",
    });
  }

  if (sentDelivery) {
    events.push({
      label: "Delivery-failure alert email",
      when: null,
      tone: "warn",
      note: "Collector delivery attempts were exhausted for the resulting backup.",
    });
  }

  if (isPartial) {
    events.push({
      label: "Partial-backup alert email",
      when: backup?.created_at || null,
      tone: "warn",
      note: "Triggered when the backup completed with partial-failure reasons.",
    });
  }

  return (
    <section className="space-y-2">
      <SectionHeading icon={Mail} title="Email Notifications" />
      {events.length === 0 ? (
        <div className="rounded-md border border-dashed bg-muted/40 px-3 py-3 text-xs text-muted-foreground">
          No alert emails have been triggered for this job.
        </div>
      ) : (
        <ul className="space-y-2">
          {events.map((e, i) => {
            const Icon: LucideIcon =
              e.tone === "warn"
                ? MailWarning
                : e.tone === "success"
                  ? ShieldCheck
                  : Mail;
            return (
              <li
                key={i}
                className={`flex items-start gap-2 rounded-md border px-3 py-2 text-xs ${
                  e.tone === "warn"
                    ? "border-amber-500/30 bg-amber-500/5"
                    : "border-border bg-muted/30"
                }`}
              >
                <Icon
                  className={`h-4 w-4 mt-0.5 shrink-0 ${
                    e.tone === "warn"
                      ? "text-amber-600"
                      : "text-muted-foreground"
                  }`}
                />
                <div className="space-y-0.5 min-w-0">
                  <div className="font-medium">{e.label}</div>
                  <div className="text-muted-foreground">
                    {e.when ? `Sent ${fmtDateTime(e.when)}` : "Not recorded"}
                  </div>
                  {e.note && (
                    <div className="text-[11px] text-muted-foreground">
                      {e.note}
                    </div>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function SectionHeading({
  icon: Icon,
  title,
  right,
  tone,
}: {
  icon: LucideIcon;
  title: string;
  right?: React.ReactNode;
  tone?: "default" | "destructive";
}) {
  return (
    <div className="flex items-center justify-between gap-2">
      <div className="flex items-center gap-1.5">
        <Icon
          className={`h-4 w-4 ${
            tone === "destructive" ? "text-destructive" : "text-muted-foreground"
          }`}
        />
        <h3 className="text-sm font-semibold">{title}</h3>
      </div>
      {right}
    </div>
  );
}

export function JobDetailLoadingFallback() {
  return (
    <div className="flex items-center justify-center py-8">
      <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
    </div>
  );
}
