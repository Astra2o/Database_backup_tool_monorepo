"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  ArrowLeft,
  Plus,
  Trash2,
  Save,
  Play,
  Loader2,
  HeartPulse,
  Bot,
  KeyRound,
  Cable,
  Info,
  CheckCircle2,
  AlertCircle,
  Hourglass,
  RefreshCw,
  Archive,
  ArchiveRestore,
  Power,
  PowerOff,
  AlertTriangle,
  XCircle,
  Clock,
  Pencil,
  Upload,
  Lock,
  Activity,
  Radio,
} from "lucide-react";
import { updateServerAction, deleteServerAction } from "@/actions/servers";
import {
  checkAgentHealthAction,
  ensureServerForAgentAction,
  activateAgentAction,
  deactivateAgentAction,
  archiveAgentAction,
  restoreAgentAction,
} from "@/actions/agents";
import {
  addEngineAction,
  removeEngineAction,
  updateEngineAction,
} from "@/actions/server-engines";
import { toast } from "sonner";
import { format, formatDistanceToNow } from "date-fns";
import {
  useJobEvents,
  type JobLiveEvent,
  type JobLiveStatus,
} from "@/hooks/use-job-events";

interface AgentInfo {
  id: number;
  agent_id: string;
  hostname: string;
  is_active: boolean;
  last_seen_at: string | null;
  token_hash: string | null;
  endpoint_url: string | null;
  cert_fingerprint: string | null;
  created_at: string;
  /** Archive timestamp. Non-null = archived (soft-deleted). */
  deleted_at: string | null;
}

interface ServerInfo {
  id: number;
  server_name: string;
  project_label: string | null;
  agent_id: number | null;
  retention_type: string;
  retention_value: number | null;
  retention_days: number | null;
  is_active: boolean;
  created_by_name: string;
}

interface AgentSystemInfo {
  os?: string;
  distro?: string;
  distroVer?: string;
  pkgMgr?: string;
  stack?: string;
  version?: string;
  arch?: string;
}

/**
 * Mirror of the persisted `server_engines.meta` shape — populated by
 * the agent on `POST /api/v1/engines/update`. See
 * `docs/db-backup/agentenginsideapi.md` §3.4 + §10 for field
 * semantics.
 */
interface EngineMeta {
  serverVersion?: string | null;
  dbCount?: number | null;
  toolPath?: string | null;
  toolVersion?: string | null;
  toolDiscoveredVia?: string | null;
  status?: string | null;
  errorCode?: string | null;
  probeError?: string | null;
  probeHint?: string | null;
  checkedAt?: string | null;
  agentVersion?: string | null;
  system?: AgentSystemInfo | null;
  [key: string]: unknown;
}

interface Engine {
  id: number;
  server_id: number;
  engine: string;
  host: string;
  port: number;
  username: string;
  is_active: boolean;
  auth_options?: Record<string, unknown> | null;
  include_databases?: string[] | null;
  exclude_databases?: string[] | null;
  meta?: EngineMeta | null;
  /**
   * Operator-supplied DIRECTORY containing the engine's CLI tool
   * (e.g. `C:\xampp\mysql\bin`). Sent to the agent via
   * `tool_paths_hint` so it overrides the agent's auto-discovery.
   * `null` means "let the agent resolve it on its own".
   */
  tool_path_hint?: string | null;
  created_at?: string;
  updated_at?: string;
}

interface StoredConnectorCopy {
  collectorId: number;
  collectorName: string;
  downloadedAt: string | null;
  reportedAt: string | null;
  retentionTier: "daily" | "weekly" | "yearly" | null;
  inventorySynced: boolean;
}

interface BackupItem {
  id: number;
  backup_id: string;
  file_name: string;
  file_size: number;
  status: string;
  partial_reason: string | null;
  collector_machine_name: string | null;
  downloaded_at: string | null;
  created_at: string;
  storedOn?: StoredConnectorCopy[];
}

interface FailedJobItem {
  id: number;
  job_id: string;
  status: string;
  triggered_by: string;
  error_message: string | null;
  scheduled_for: string;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
}

interface ScheduledJobInfo {
  id: number;
  job_id: string;
  status: string;
  triggered_by: string;
  scheduled_for: string;
  dispatch_attempts: number;
  last_dispatch_at: string | null;
  error_message: string | null;
}

/**
 * Initial active-jobs payload from the server. Once mounted, the
 * live SSE feed (`useJobEvents`) overrides every mutable field on
 * each row — so we only need the basics here to render the first
 * frame without flicker before the first snapshot arrives.
 */
export interface ActiveJobInfo {
  id: number;
  job_id: string;
  server_id: number;
  status: string;
  triggered_by: string;
  triggered_by_user_name: string | null;
  scheduled_for: string;
  started_at: string | null;
  local_ready_at: string | null;
  upload_permit_sent_at: string | null;
  local_size_bytes: number | null;
  progress_state: string | null;
  progress_percent: number | null;
  progress_current: string | null;
  progress_message: string | null;
  progress_updated_at: string | null;
  dispatch_attempts: number;
  last_dispatch_at: string | null;
  error_message: string | null;
  created_at: string;
}

const DEFAULT_PORTS: Record<string, number> = {
  mysql: 3306,
  postgres: 5432,
  mongo: 27017,
};

export function AgentDetailClient({
  agent,
  server,
  engines,
  recentBackups,
  recentFailedJobs,
  nextScheduled,
  activeJobs,
  connectorRetentionPolicy,
}: {
  agent: AgentInfo;
  server: ServerInfo | null;
  engines: Engine[];
  recentBackups: BackupItem[];
  recentFailedJobs: FailedJobItem[];
  nextScheduled: ScheduledJobInfo | null;
  activeJobs: ActiveJobInfo[];
  connectorRetentionPolicy: {
    dailyDays: number;
    weeklySundays: number;
    yearlySlots: number;
  } | null;
}) {
  const [saving, setSaving] = useState(false);
  const [checking, setChecking] = useState(false);
  const [provisioning, setProvisioning] = useState(false);
  const [showEngineDialog, setShowEngineDialog] = useState(false);
  const [engineType, setEngineType] = useState<string>("mysql");
  const [addingEngine, setAddingEngine] = useState(false);
  // Reveals the tool-path input in the Add Engine form. Stays off
  // by default so the common case (let the agent auto-discover) is
  // one fewer field to read.
  const [addCustomToolPath, setAddCustomToolPath] = useState(false);
  // Store ONLY the id and derive the live engine from `engines` on
  // every render — that way `router.refresh()` automatically pumps
  // fresh probe / hint data into the open dialog without us having
  // to sync via `useEffect` (which the React Compiler bans). When
  // the row disappears (e.g. operator deleted it from another tab)
  // the derived value becomes `null` and the dialog closes itself.
  const [viewingEngineId, setViewingEngineId] = useState<number | null>(null);
  const viewingEngine =
    viewingEngineId != null
      ? engines.find((e) => e.id === viewingEngineId) ?? null
      : null;

  // The Edit modal stacks ON TOP of the details dialog — operator
  // clicks "Edit engine" inside details → both are open → on save
  // the edit dialog closes, the details dialog stays open and shows
  // the freshly persisted values (re-derived from `engines`).
  const [editingEngineId, setEditingEngineId] = useState<number | null>(null);
  const editingEngine =
    editingEngineId != null
      ? engines.find((e) => e.id === editingEngineId) ?? null
      : null;

  const [reloadingBackups, setReloadingBackups] = useState(false);
  const [togglingActive, setTogglingActive] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const router = useRouter();

  // Phase F — live SSE feed for every job that started out active on
  // this page. The hook fans out one EventSource to
  // `/api/admin/job-events` and keeps the snapshot map fresh every
  // 10 s until each job hits a terminal status.
  // Derive the watched-IDs straight from the SSR-rendered active set.
  // `activeJobs` only changes reference on `router.refresh()` (NOT on
  // SSE snapshot ticks, which live in the hook's own state), so this
  // stays stable between refreshes — and the hook itself only tears
  // down + rebuilds the EventSource when the actual ID set changes.
  // Deriving it (rather than freezing at mount) means a freshly
  // triggered "Backup Now" job, pulled in by the post-trigger
  // refresh, immediately joins the live subscription.
  const activeJobIds = useMemo(
    () => activeJobs.map((j) => j.id),
    [activeJobs]
  );
  const {
    snapshots: liveJobs,
    status: liveStatus,
    lastUpdateAt: liveUpdatedAt,
  } = useJobEvents(activeJobIds);

  // Latest entry across both feeds — surfaces in the connection card
  // so the operator gets a status at a glance without scrolling.
  const lastBackup = recentBackups[0] ?? null;
  const lastFailedJob = recentFailedJobs[0] ?? null;
  const lastBackupTs = lastBackup ? new Date(lastBackup.created_at).getTime() : 0;
  const lastFailedTs = lastFailedJob
    ? new Date(lastFailedJob.created_at).getTime()
    : 0;
  /** Whichever happened last — a job that never produced a file beats an old success. */
  const latestActivity:
    | { kind: "backup"; row: BackupItem }
    | { kind: "failed_job"; row: FailedJobItem }
    | null = lastFailedTs > lastBackupTs && lastFailedJob
    ? { kind: "failed_job", row: lastFailedJob }
    : lastBackup
    ? { kind: "backup", row: lastBackup }
    : null;

  async function handleReloadBackups() {
    setReloadingBackups(true);
    router.refresh();
    // brief visual feedback even if refresh resolves instantly
    setTimeout(() => setReloadingBackups(false), 600);
  }

  async function handleCreateServer() {
    setProvisioning(true);
    const result = await ensureServerForAgentAction(agent.id);
    setProvisioning(false);
    if ("error" in result) {
      toast.error(result.error);
    } else {
      toast.success("Server created");
      router.refresh();
    }
  }

  async function handleSaveServer(formData: FormData) {
    if (!server) return;
    setSaving(true);
    const result = await updateServerAction(server.id, formData);
    setSaving(false);
    if ("error" in result) {
      toast.error(result.error);
    } else {
      toast.success("Server updated");
      router.refresh();
    }
  }

  async function handleDeleteServer() {
    if (!server) return;
    if (!confirm("Delete this server and all its backup data?")) return;
    const result = await deleteServerAction(server.id);
    if ("error" in result) {
      toast.error(result.error);
    } else {
      toast.success("Server deleted");
      router.push("/backup/agents");
    }
  }

  async function handleAddEngine(formData: FormData) {
    if (!server) {
      toast.error(
        "Link a server first — engines belong to a server, not to the agent itself."
      );
      return;
    }
    setAddingEngine(true);
    formData.set("server_id", String(server.id));
    const result = await addEngineAction(formData);
    setAddingEngine(false);
    if ("error" in result) {
      toast.error(result.error);
    } else {
      toast.success("Engine added");
      setShowEngineDialog(false);
      router.refresh();
    }
  }

  async function handleRemoveEngine(engineId: number) {
    if (!server) return;
    if (!confirm("Remove this engine configuration?")) return;
    const result = await removeEngineAction(engineId, server.id);
    if ("error" in result) {
      toast.error(result.error);
    } else {
      toast.success("Engine removed");
      router.refresh();
    }
  }

  async function handleCheckHealth() {
    setChecking(true);
    const r = await checkAgentHealthAction(agent.id);
    setChecking(false);
    if (r.ok) {
      toast.success(`${agent.hostname} is online`);
      router.refresh();
    } else {
      const detail = r.status ? `${r.error} (HTTP ${r.status})` : r.error;
      toast.error(`Unreachable: ${detail}`);
    }
  }

  async function handleToggleActive() {
    if (agent.is_active) {
      if (
        !confirm(
          "Deactivate this agent? It will be skipped by the daily scheduler and the dispatcher until you re-activate it. Existing backups and pending downloads are unaffected."
        )
      ) {
        return;
      }
    }
    setTogglingActive(true);
    const result = agent.is_active
      ? await deactivateAgentAction(agent.id)
      : await activateAgentAction(agent.id);
    setTogglingActive(false);
    if ("error" in result) {
      toast.error(result.error);
      return;
    }
    toast.success(agent.is_active ? "Agent deactivated" : "Agent activated");
    router.refresh();
  }

  async function handleArchive() {
    if (
      !confirm(
        "Archive this agent?\n\n• It will move to the Archived tab.\n• The daily scheduler & dispatcher will skip it.\n• The linked server (if any) is removed too.\n• Existing backups are PRESERVED — connectors can still pull anything they haven't downloaded yet.\n\nYou can restore it later from the Archived tab."
      )
    ) {
      return;
    }
    setArchiving(true);
    const result = await archiveAgentAction(agent.id);
    setArchiving(false);
    if ("error" in result) {
      toast.error(result.error);
      return;
    }
    toast.success("Agent archived");
    router.push("/backup/agents");
  }

  async function handleRestore() {
    setRestoring(true);
    const result = await restoreAgentAction(agent.id);
    setRestoring(false);
    if ("error" in result) {
      toast.error(result.error);
      return;
    }
    toast.success(
      "Agent restored. Create a server for it from the Connection card to resume backups."
    );
    router.refresh();
  }

  async function triggerBackup() {
    if (!server) return;
    try {
      const res = await fetch("/api/backup/trigger", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ serverId: server.id }),
      });
      const data = await res.json();
      if (res.ok) {
        toast.success("Backup triggered");
        // Pull the freshly-created job into `activeJobs` so the
        // Active Jobs panel appears and its ID joins the live SSE
        // subscription — no manual reload needed.
        router.refresh();
      } else {
        toast.error(data.error || "Failed");
      }
    } catch {
      toast.error("Failed to trigger backup");
    }
  }

  const isRegistered = agent.token_hash !== null;
  const isArchived = agent.deleted_at !== null;

  return (
    <div className="space-y-6 max-w-7xl">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <Button
            variant="ghost"
            size="icon"
            render={<Link href="/backup/agents" />}
          >
            <ArrowLeft className="h-4 w-4" />
          </Button>
          <div>
            <h1 className="text-2xl font-bold tracking-tight flex items-center gap-2">
              {server?.server_name ?? agent.hostname}
              {isArchived && (
                <Badge variant="outline" className="border-muted-foreground/40">
                  <Archive className="mr-1 h-3 w-3" /> Archived
                </Badge>
              )}
              {isRegistered && !isArchived && !agent.is_active && (
                <Badge
                  variant="outline"
                  className="border-amber-500/40 text-amber-600 dark:text-amber-400"
                >
                  <PowerOff className="mr-1 h-3 w-3" /> Deactivated
                </Badge>
              )}
            </h1>
            <p className="text-muted-foreground">
              {server?.project_label || "No project"}
              {server && ` • Created by ${server.created_by_name}`}
            </p>
          </div>
        </div>
        <div className="flex gap-2">
          {isArchived ? (
            <Button onClick={handleRestore} disabled={restoring}>
              {restoring ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <ArchiveRestore className="mr-2 h-4 w-4" />
              )}
              Restore Agent
            </Button>
          ) : (
            <>
              <Button
                variant="outline"
                onClick={handleCheckHealth}
                disabled={checking || !agent.endpoint_url}
              >
                {checking ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                ) : (
                  <HeartPulse className="mr-2 h-4 w-4" />
                )}
                Check Health
              </Button>
              {isRegistered && (
                <Button
                  variant="outline"
                  onClick={handleToggleActive}
                  disabled={togglingActive}
                  title={
                    agent.is_active
                      ? "Pause scheduling for this agent without removing history"
                      : "Re-enable scheduling for this agent"
                  }
                >
                  {togglingActive ? (
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  ) : agent.is_active ? (
                    <PowerOff className="mr-2 h-4 w-4" />
                  ) : (
                    <Power className="mr-2 h-4 w-4" />
                  )}
                  {agent.is_active ? "Deactivate" : "Activate"}
                </Button>
              )}
              {server && (
                <Button
                  variant="outline"
                  onClick={triggerBackup}
                  disabled={
                    !server.is_active ||
                    !server.agent_id ||
                    engines.length === 0 ||
                    !agent.is_active
                  }
                  title={
                    !agent.is_active
                      ? "Agent is deactivated — activate it to trigger backups"
                      : engines.length === 0
                      ? "Add at least one engine first"
                      : undefined
                  }
                >
                  <Play className="mr-2 h-4 w-4" /> Backup Now
                </Button>
              )}
              {server && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleDeleteServer}
                  title="Remove this server + its engine configs. Agent stays. Backups already taken are preserved."
                >
                  <Trash2 className="mr-2 h-4 w-4" /> Delete Server
                </Button>
              )}
              {isRegistered && (
                <Button
                  variant="destructive"
                  size="sm"
                  onClick={handleArchive}
                  disabled={archiving}
                  title="Move this agent to the Archived tab. Backups are preserved."
                >
                  {archiving ? (
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  ) : (
                    <Archive className="mr-2 h-4 w-4" />
                  )}
                  Archive Agent
                </Button>
              )}
            </>
          )}
        </div>
      </div>

      {isArchived && (
        <div className="rounded-md border border-muted-foreground/30 bg-muted/40 p-3 text-sm flex items-start gap-2">
          <Archive className="h-4 w-4 mt-0.5 shrink-0 text-muted-foreground" />
          <div className="space-y-0.5">
            <div className="font-medium">This agent is archived</div>
            <p className="text-muted-foreground text-xs">
              Archived on{" "}
              {format(new Date(agent.deleted_at!), "MMM d, yyyy HH:mm")}. The
              daily scheduler and dispatcher both skip it. Historical backups
              remain available — any file a connector hasn't downloaded yet is
              still served. Click <b>Restore Agent</b> to bring it back.
            </p>
          </div>
        </div>
      )}

      {!isArchived && isRegistered && !agent.is_active && (
        <div className="rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-sm flex items-start gap-2">
          <PowerOff className="h-4 w-4 mt-0.5 shrink-0 text-amber-500" />
          <div className="space-y-0.5">
            <div className="font-medium text-amber-700 dark:text-amber-300">
              Agent is deactivated
            </div>
            <p className="text-muted-foreground text-xs">
              No new scheduled jobs will be created for this agent, and any
              pending jobs will be skipped by the dispatcher until you
              re-activate it. Existing backup files are unaffected.
            </p>
          </div>
        </div>
      )}

      {!isArchived &&
        isRegistered &&
        agent.is_active &&
        server &&
        engines.length === 0 && (
          <div className="rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-sm flex items-start gap-2">
            <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0 text-amber-500" />
            <div className="space-y-0.5">
              <div className="font-medium text-amber-700 dark:text-amber-300">
                No engines configured
              </div>
              <p className="text-muted-foreground text-xs">
                The daily scheduler only creates jobs for agents that have at
                least one active database engine. Add one from the Engines
                section below to enable scheduled backups.
              </p>
            </div>
          </div>
        )}

      {/*
        Two-column layout once we have a server: existing config cards
        on the left, a sticky backups feed on the right. On smaller
        screens (and pre-server) the right panel collapses below.
      */}
      <div
        className={
          server
            ? "grid gap-6 lg:grid-cols-3"
            : "grid gap-6"
        }
      >
        <div className={server ? "space-y-6 lg:col-span-2" : "space-y-6"}>

      {/* Agent connection card */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2">
            <Bot className="h-4 w-4 text-primary" /> Agent Connection
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="grid gap-3 md:grid-cols-2">
            <Field label="Hostname" value={agent.hostname} />
            <Field
              label="Status"
              value={
                <div className="flex items-center gap-2">
                  <Badge variant={agent.is_active ? "default" : "secondary"}>
                    {agent.is_active ? "Active" : "Inactive"}
                  </Badge>
                  {!isRegistered && (
                    <Badge
                      variant="outline"
                      className="text-xs inline-flex items-center gap-1"
                    >
                      <Hourglass className="h-3 w-3" />
                      Awaiting Registration
                    </Badge>
                  )}
                </div>
              }
            />
            <Field
              label="Endpoint"
              value={
                agent.endpoint_url ? (
                  <code className="text-xs bg-muted px-1.5 py-0.5 rounded break-all">
                    {agent.endpoint_url}
                  </code>
                ) : (
                  <span className="text-xs text-muted-foreground">—</span>
                )
              }
            />
            <Field
              label="Last Health Check"
              value={
                agent.last_seen_at ? (
                  <div className="space-y-0.5">
                    <div>{format(new Date(agent.last_seen_at), "MMM d, HH:mm")}</div>
                    <div className="text-xs text-muted-foreground">
                      {formatDistanceToNow(new Date(agent.last_seen_at), {
                        addSuffix: true,
                      })}
                    </div>
                  </div>
                ) : (
                  <span className="text-muted-foreground">Never checked</span>
                )
              }
            />
            <Field
              label="Agent ID"
              value={
                <code className="text-xs text-muted-foreground">
                  {agent.agent_id}
                </code>
              }
            />
            <Field
              label="Cert Fingerprint"
              value={
                agent.cert_fingerprint ? (
                  <code className="text-[10px] text-muted-foreground break-all">
                    {agent.cert_fingerprint}
                  </code>
                ) : (
                  <span className="text-xs text-muted-foreground">—</span>
                )
              }
            />
            <Field
              label="Last Backup"
              value={<LastBackupSummary activity={latestActivity} />}
            />
            <Field
              label="Scheduled Backup"
              value={
                <ScheduledBackupSummary
                  job={nextScheduled}
                  engineCount={engines.length}
                />
              }
            />
          </div>
        </CardContent>
      </Card>

      {/* Server settings card */}
      {server ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2">
              <Cable className="h-4 w-4 text-primary" /> Server Settings
            </CardTitle>
          </CardHeader>
          <CardContent>
            <form action={handleSaveServer} className="space-y-4">
              <div className="grid gap-4 md:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="server_name">Server Name</Label>
                  <Input
                    id="server_name"
                    name="server_name"
                    defaultValue={server.server_name}
                    required
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="project_label">Project Label</Label>
                  <Input
                    id="project_label"
                    name="project_label"
                    defaultValue={server.project_label || ""}
                  />
                </div>
              </div>
              <div className="grid gap-4 md:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="retention_days">
                    Daily retention override (days)
                  </Label>
                  <Input
                    id="retention_days"
                    name="retention_days"
                    type="number"
                    min={1}
                    max={30}
                    defaultValue={server.retention_days ?? ""}
                    placeholder={
                      connectorRetentionPolicy
                        ? `Connector default: ${connectorRetentionPolicy.dailyDays}`
                        : "Connector default: 7"
                    }
                  />
                  <p className="text-xs text-muted-foreground">
                    Leave blank to inherit the connector&apos;s daily tier.
                    Weekly/yearly tiers use connector policy.
                  </p>
                </div>
                {connectorRetentionPolicy && (
                  <div className="space-y-2 rounded-md border bg-muted/20 p-3 text-sm">
                    <div className="font-medium text-xs uppercase tracking-wide text-muted-foreground">
                      Connector retention (read-only)
                    </div>
                    <ul className="space-y-1 text-xs text-muted-foreground">
                      <li>
                        Daily:{" "}
                        {server.retention_days ??
                          connectorRetentionPolicy.dailyDays}{" "}
                        days
                      </li>
                      <li>
                        Weekly: {connectorRetentionPolicy.weeklySundays}{" "}
                        Sundays
                      </li>
                      <li>
                        Yearly: {connectorRetentionPolicy.yearlySlots} anchor
                        slots
                      </li>
                    </ul>
                  </div>
                )}
              </div>
              <input type="hidden" name="retention_type" value="use_global" />
              <input type="hidden" name="retention_value" value="" />
              {/* Keep agent_id stable — this agent is the server's agent */}
              <input
                type="hidden"
                name="agent_id"
                value={String(agent.id)}
              />
              <Button type="submit" disabled={saving}>
                {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                <Save className="mr-2 h-4 w-4" /> Save Changes
              </Button>
            </form>
          </CardContent>
        </Card>
      ) : (
        <Card className="border-amber-500/30 bg-amber-500/5">
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2">
              <KeyRound className="h-4 w-4 text-amber-500" /> No Server Linked
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            <p>
              This is a legacy agent that registered before servers were
              auto-provisioned. One click below creates a server entry tied
              to <code className="bg-muted px-1 rounded">{agent.hostname}</code>
              {" "}so you can add database engines.
            </p>
            <div>
              <Button onClick={handleCreateServer} disabled={provisioning}>
                {provisioning ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                ) : (
                  <Plus className="mr-2 h-4 w-4" />
                )}
                Create Server
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Database engines card */}
      {server && (
        <Card>
          <CardHeader className="flex flex-row items-center justify-between">
            <CardTitle className="text-base">
              Database Engines ({engines.length})
            </CardTitle>
            <Button size="sm" onClick={() => setShowEngineDialog(true)}>
              <Plus className="mr-2 h-4 w-4" /> Add Engine
            </Button>
          </CardHeader>
          <CardContent>
            {engines.length === 0 ? (
              <p className="text-sm text-muted-foreground text-center py-4">
                No database engines configured. Add at least one engine to
                enable backups.
              </p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Engine</TableHead>
                    <TableHead>Host</TableHead>
                    <TableHead>Port</TableHead>
                    <TableHead>Username</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="w-[50px]" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {engines.map((engine) => {
                    const meta = engine.meta;
                    const probeOk = meta?.status === "ok";
                    const probeFailed = !!meta && meta.status !== "ok" && !!meta.status;
                    return (
                      <TableRow
                        key={engine.id}
                        className="cursor-pointer hover:bg-muted/40"
                        onClick={() => setViewingEngineId(engine.id)}
                      >
                        <TableCell>
                          <Badge variant="outline" className="capitalize">
                            {engine.engine}
                          </Badge>
                        </TableCell>
                        <TableCell>{engine.host}</TableCell>
                        <TableCell>{engine.port}</TableCell>
                        <TableCell>{engine.username}</TableCell>
                        <TableCell>
                          <div className="flex items-center gap-2">
                            <Badge
                              variant={engine.is_active ? "default" : "secondary"}
                            >
                              {engine.is_active ? "Active" : "Inactive"}
                            </Badge>
                            {probeOk && meta?.serverVersion && (
                              <span
                                className="inline-flex items-center gap-1 text-[10px] text-emerald-600 dark:text-emerald-400"
                                title={`Probed ${meta.serverVersion}${
                                  typeof meta.dbCount === "number"
                                    ? ` • ${meta.dbCount} DB${meta.dbCount === 1 ? "" : "s"}`
                                    : ""
                                }`}
                              >
                                <CheckCircle2 className="h-3 w-3" />
                                {meta.serverVersion}
                              </span>
                            )}
                            {probeFailed && (
                              <span
                                className="inline-flex items-center gap-1 text-[10px] text-amber-600 dark:text-amber-400"
                                title={meta?.probeError ?? meta?.status ?? ""}
                              >
                                <AlertCircle className="h-3 w-3" />
                                {humanizeStatus(meta?.status)}
                              </span>
                            )}
                          </div>
                        </TableCell>
                        <TableCell onClick={(e) => e.stopPropagation()}>
                          <div className="flex items-center justify-end gap-1">
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-7 w-7"
                              onClick={() => setViewingEngineId(engine.id)}
                              title="View configuration"
                            >
                              <Info className="h-3.5 w-3.5" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-7 w-7"
                              onClick={() => handleRemoveEngine(engine.id)}
                              title="Remove engine"
                            >
                              <Trash2 className="h-3.5 w-3.5 text-destructive" />
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      )}
        </div>

        {server && (
          <div className="space-y-6 lg:col-span-1">
            {activeJobs.length > 0 && (
              <ActiveJobsPanel
                initialJobs={activeJobs}
                liveJobs={liveJobs}
                liveStatus={liveStatus}
                liveUpdatedAt={liveUpdatedAt}
              />
            )}
            <BackupsPanel
              backups={recentBackups}
              failedJobs={recentFailedJobs}
              reloading={reloadingBackups}
              onReload={handleReloadBackups}
            />
          </div>
        )}
      </div>

      <Dialog
        open={showEngineDialog}
        onOpenChange={(open) => {
          setShowEngineDialog(open);
          if (!open) setAddCustomToolPath(false);
        }}
      >
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Add Database Engine</DialogTitle>
          </DialogHeader>
          <form action={handleAddEngine} className="space-y-4">
            <div className="space-y-2">
              <Label>Engine Type</Label>
              <Select
                name="engine"
                value={engineType}
                onValueChange={(v) => v && setEngineType(v)}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="mysql">MySQL</SelectItem>
                  <SelectItem value="postgres">PostgreSQL</SelectItem>
                  <SelectItem value="mongo">MongoDB</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="grid gap-4 grid-cols-2">
              <div className="space-y-2">
                <Label>Host</Label>
                <Input name="host" defaultValue="localhost" />
              </div>
              <div className="space-y-2">
                <Label>Port</Label>
                <Input
                  name="port"
                  type="number"
                  // keyed on engineType so the default updates when user changes engine
                  key={engineType}
                  defaultValue={DEFAULT_PORTS[engineType] ?? 3306}
                />
              </div>
            </div>
            <div className="grid gap-4 grid-cols-2">
              <div className="space-y-2">
                <Label>Username</Label>
                <Input name="username" required />
              </div>
              <div className="space-y-2">
                <Label>
                  Password{" "}
                  <span className="text-xs font-normal text-muted-foreground">
                    (optional)
                  </span>
                </Label>
                <Input
                  name="password"
                  type="password"
                  autoComplete="new-password"
                  placeholder="Leave blank if none"
                />
              </div>
            </div>

            <div className="space-y-2 rounded-md border bg-muted/20 p-3">
              <div className="flex items-start gap-2">
                <input
                  id="add_custom_tool_path"
                  type="checkbox"
                  checked={addCustomToolPath}
                  onChange={(e) => setAddCustomToolPath(e.target.checked)}
                  className="mt-1 h-4 w-4 rounded border-input"
                />
                <div className="space-y-0.5 min-w-0 flex-1">
                  <Label
                    htmlFor="add_custom_tool_path"
                    className="cursor-pointer"
                  >
                    I want to set a custom tool path
                  </Label>
                  <p className="text-[11px] text-muted-foreground">
                    Default: agent auto-discovers the CLI binary (works
                    out of the box on most setups). Tick this only if you
                    need the agent to use a SPECIFIC install — e.g.
                    XAMPP&apos;s MySQL when the system also has another.
                  </p>
                </div>
              </div>

              {addCustomToolPath && (
                <div className="pl-6 space-y-1">
                  <Input
                    name="tool_path_hint"
                    placeholder={
                      ENGINE_PATH_PLACEHOLDER[engineType] ?? "/usr/local/bin"
                    }
                    spellCheck={false}
                    autoCapitalize="none"
                    autoCorrect="off"
                    className="font-mono text-xs"
                  />
                  <p className="text-[10px] text-muted-foreground">
                    Directory only — no executable name. Example:{" "}
                    <code className="bg-background border rounded px-1">
                      {ENGINE_PATH_PLACEHOLDER[engineType] ??
                        "/usr/local/bin"}
                    </code>
                  </p>
                </div>
              )}
            </div>

            <Button
              type="submit"
              disabled={addingEngine}
              className="w-full"
            >
              {addingEngine && (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              )}
              Add Engine
            </Button>
          </form>
        </DialogContent>
      </Dialog>

      <EngineDetailsDialog
        engine={viewingEngine}
        onClose={() => setViewingEngineId(null)}
        onEdit={(id) => setEditingEngineId(id)}
      />

      <EditEngineDialog
        engine={editingEngine}
        serverId={server?.id ?? null}
        onClose={() => setEditingEngineId(null)}
        onSaved={() => router.refresh()}
      />
    </div>
  );
}

function EngineDetailsDialog({
  engine,
  onClose,
  onEdit,
}: {
  engine: Engine | null;
  onClose: () => void;
  /**
   * Invoked when the operator wants to edit the engine. Parent
   * opens an `EditEngineDialog` on top of this one; on save the
   * parent does `router.refresh()` and our derived view rebinds to
   * the fresh row so probe data updates without a reopen.
   */
  onEdit: (engineId: number) => void;
}) {
  if (!engine) return null;

  const meta = engine.meta ?? null;
  const hasProbe =
    !!meta &&
    (meta.status != null ||
      meta.serverVersion != null ||
      meta.toolPath != null ||
      meta.probeError != null);

  return (
    <Dialog open={!!engine} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 capitalize">
            <Cable className="h-4 w-4 text-primary" />
            {engine.engine} engine
            <Badge variant={engine.is_active ? "default" : "secondary"}>
              {engine.is_active ? "Active" : "Inactive"}
            </Badge>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="ml-auto"
              onClick={() => onEdit(engine.id)}
            >
              <Pencil className="h-3.5 w-3.5" />
              <span className="ml-1.5">Edit engine</span>
            </Button>
          </DialogTitle>
        </DialogHeader>

        <div className="space-y-5">
          <section className="space-y-2">
            <div className="text-xs uppercase tracking-wide text-muted-foreground">
              Connection
            </div>
            <div className="grid gap-3 md:grid-cols-2 rounded-md border bg-muted/20 p-3">
              <Field label="Host" value={<code className="text-xs">{engine.host}</code>} />
              <Field label="Port" value={<code className="text-xs">{engine.port}</code>} />
              <Field label="Username" value={<code className="text-xs">{engine.username}</code>} />
              <Field
                label="Updated"
                value={
                  engine.updated_at
                    ? format(new Date(engine.updated_at), "MMM d, HH:mm")
                    : "—"
                }
              />
            </div>
          </section>

          {(engine.auth_options ||
            (engine.include_databases && engine.include_databases.length > 0) ||
            (engine.exclude_databases && engine.exclude_databases.length > 0)) && (
            <section className="space-y-2">
              <div className="text-xs uppercase tracking-wide text-muted-foreground">
                Backup scope
              </div>
              <div className="space-y-3 rounded-md border bg-muted/20 p-3 text-sm">
                {engine.include_databases && engine.include_databases.length > 0 && (
                  <Field
                    label="Include databases"
                    value={
                      <div className="flex flex-wrap gap-1">
                        {engine.include_databases.map((db) => (
                          <Badge key={db} variant="outline" className="text-[10px]">
                            {db}
                          </Badge>
                        ))}
                      </div>
                    }
                  />
                )}
                {engine.exclude_databases && engine.exclude_databases.length > 0 && (
                  <Field
                    label="Exclude databases"
                    value={
                      <div className="flex flex-wrap gap-1">
                        {engine.exclude_databases.map((db) => (
                          <Badge key={db} variant="outline" className="text-[10px]">
                            {db}
                          </Badge>
                        ))}
                      </div>
                    }
                  />
                )}
                {engine.auth_options && (
                  <Field
                    label="Auth options"
                    value={
                      <pre className="text-[11px] bg-background border rounded p-2 overflow-x-auto">
                        {JSON.stringify(engine.auth_options, null, 2)}
                      </pre>
                    }
                  />
                )}
              </div>
            </section>
          )}

          <section className="space-y-2">
            <div className="flex items-center justify-between">
              <div className="text-xs uppercase tracking-wide text-muted-foreground">
                Agent-reported probe
              </div>
              {meta?.checkedAt && (
                <span className="text-[10px] text-muted-foreground">
                  probed {format(new Date(meta.checkedAt), "MMM d, HH:mm")}
                </span>
              )}
            </div>

            {!hasProbe ? (
              <div className="rounded-md border border-dashed bg-muted/10 p-3 text-sm text-muted-foreground">
                The agent has not reported probe results for this engine
                yet. They populate after the next successful{" "}
                <code className="text-xs">/api/v1/engines/update</code> push
                (e.g. when you edit the engine, or when the agent reconnects).
              </div>
            ) : (
              <div className="space-y-3 rounded-md border bg-muted/20 p-3">
                {meta?.status === "ok" ? (
                  <div className="flex items-center gap-2 text-sm text-emerald-700 dark:text-emerald-400">
                    <CheckCircle2 className="h-4 w-4" />
                    Probed successfully
                  </div>
                ) : (
                  <div className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/5 p-2 text-sm">
                    <AlertCircle className="h-4 w-4 text-amber-500 mt-0.5 shrink-0" />
                    <div className="space-y-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-medium text-amber-700 dark:text-amber-400">
                          {humanizeStatus(meta?.status)}
                        </span>
                        {meta?.errorCode && (
                          <code className="text-[10px] bg-background border rounded px-1.5 py-0.5">
                            {meta.errorCode}
                          </code>
                        )}
                      </div>
                      {meta?.probeError && (
                        <div className="text-xs text-muted-foreground break-all">
                          {meta.probeError}
                        </div>
                      )}
                      {meta?.probeHint && (
                        <div className="text-xs text-foreground/80 break-all">
                          {meta.probeHint}
                        </div>
                      )}
                    </div>
                  </div>
                )}

                <div className="grid gap-3 md:grid-cols-2">
                  <Field
                    label="Server version"
                    value={
                      meta?.serverVersion ? (
                        <code className="text-xs">{meta.serverVersion}</code>
                      ) : (
                        <span className="text-xs text-muted-foreground">—</span>
                      )
                    }
                  />
                  <Field
                    label="DB count"
                    value={
                      typeof meta?.dbCount === "number" ? (
                        <code className="text-xs">{meta.dbCount}</code>
                      ) : (
                        <span className="text-xs text-muted-foreground">—</span>
                      )
                    }
                  />
                  <Field
                    label="Tool path"
                    value={
                      <ToolPathDisplay
                        path={meta?.toolPath ?? null}
                        discoveredVia={meta?.toolDiscoveredVia ?? null}
                        savedHint={engine.tool_path_hint ?? null}
                      />
                    }
                  />
                  <Field
                    label="Tool version"
                    value={
                      meta?.toolVersion ? (
                        <code className="text-xs">{meta.toolVersion}</code>
                      ) : (
                        <span className="text-xs text-muted-foreground">—</span>
                      )
                    }
                  />
                  <Field
                    label="Agent version"
                    value={
                      meta?.agentVersion ? (
                        <code className="text-xs">{meta.agentVersion}</code>
                      ) : (
                        <span className="text-xs text-muted-foreground">—</span>
                      )
                    }
                  />
                </div>

                {meta?.system && (
                  <Field
                    label="Host"
                    value={
                      <span className="text-xs text-muted-foreground">
                        {[
                          meta.system.version,
                          meta.system.arch,
                          meta.system.pkgMgr ? `pkgMgr=${meta.system.pkgMgr}` : null,
                          meta.system.stack ? `stack=${meta.system.stack}` : null,
                        ]
                          .filter(Boolean)
                          .join(" • ")}
                      </span>
                    }
                  />
                )}

                {meta && hasExtraMetaKeys(meta) && (
                  <details className="text-xs">
                    <summary className="cursor-pointer text-muted-foreground hover:text-foreground">
                      Raw meta
                    </summary>
                    <pre className="mt-2 bg-background border rounded p-2 overflow-x-auto text-[11px]">
                      {JSON.stringify(meta, null, 2)}
                    </pre>
                  </details>
                )}
              </div>
            )}
          </section>

          {engine.tool_path_hint && (
            <section className="space-y-2">
              <div className="text-xs uppercase tracking-wide text-muted-foreground">
                Tool path override
              </div>
              <div className="rounded-md border bg-muted/20 p-3 text-sm flex items-start gap-2">
                <Pencil className="h-3.5 w-3.5 mt-0.5 text-muted-foreground shrink-0" />
                <div className="space-y-1 min-w-0">
                  <code className="text-[11px] break-all">
                    {engine.tool_path_hint}
                  </code>
                  <p className="text-[11px] text-muted-foreground">
                    Sent to the agent as a hint on every push. Open <b>Edit
                    engine</b> to change or clear it.
                  </p>
                </div>
              </div>
            </section>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Render the agent-reported tool path with a small badge that explains
 * the source — was it the operator's override, an auto-discovered
 * path, or a manual lock? Keeps the probe grid info-dense without an
 * extra "Discovered via" column to scan.
 */
function ToolPathDisplay({
  path,
  discoveredVia,
  savedHint,
}: {
  path: string | null;
  discoveredVia: string | null;
  savedHint: string | null;
}) {
  if (!path) {
    return savedHint ? (
      <span className="text-xs text-muted-foreground inline-flex items-center gap-1.5">
        Awaiting probe
        <Badge variant="outline" className="text-[10px]">
          override pending
        </Badge>
      </span>
    ) : (
      <span className="text-xs text-muted-foreground">—</span>
    );
  }

  const meta = badgeForDiscoveryTier(discoveredVia);
  return (
    <div className="space-y-1 min-w-0">
      <code className="text-[11px] break-all">{path}</code>
      <div className="flex items-center gap-1.5">
        <Badge variant={meta.variant} className="text-[10px]">
          {meta.label}
        </Badge>
        {discoveredVia && discoveredVia !== "monitool" && (
          <span className="text-[10px] text-muted-foreground">
            via <code>{discoveredVia}</code>
          </span>
        )}
      </div>
    </div>
  );
}

/**
 * Map the agent's `toolDiscoveredVia` enum (`saved` / `monitool` /
 * `path` / `known` / `glob` / `walk` / `manual`) into a user-facing
 * pill. The exact tier is still surfaced as smaller secondary text
 * for the curious — most operators only care about
 * "Override vs. Auto-discovered".
 */
function badgeForDiscoveryTier(
  via: string | null
): { label: string; variant: "default" | "secondary" | "outline" } {
  if (via === "monitool") {
    return { label: "Override", variant: "default" };
  }
  if (via === "manual") {
    return { label: "Manual", variant: "outline" };
  }
  if (!via) {
    return { label: "Agent auto", variant: "secondary" };
  }
  return { label: "Auto-discovered", variant: "secondary" };
}

const KNOWN_META_KEYS = new Set([
  "serverVersion",
  "dbCount",
  "toolPath",
  "toolVersion",
  "toolDiscoveredVia",
  "status",
  "errorCode",
  "probeError",
  "probeHint",
  "checkedAt",
  "agentVersion",
  "system",
]);

function hasExtraMetaKeys(meta: EngineMeta): boolean {
  return Object.keys(meta).some((k) => !KNOWN_META_KEYS.has(k));
}

/**
 * Pretty-print the agent's `probes[].status` enum (see
 * `agentenginsideapi.md` §4) into a short human-readable label that
 * fits in inline pills and section headers.
 */
function humanizeStatus(status: string | null | undefined): string {
  switch (status) {
    case "ok":
      return "Healthy";
    case "config_invalid":
      return "Config invalid";
    case "tcp_unreachable":
      return "Unreachable";
    case "auth_failed":
      return "Auth failed";
    case "tool_missing":
      return "Tool missing";
    case "tool_error":
      return "Tool error";
    case "timeout":
      return "Timeout";
    case "unsupported":
      return "Unsupported";
    default:
      return status ? status : "Probe failed";
  }
}

const ENGINE_PATH_PLACEHOLDER: Record<string, string> = {
  mysql: "C:\\xampp\\mysql\\bin",
  postgres: "C:\\Program Files\\PostgreSQL\\16\\bin",
  mongo: "/usr/local/bin",
};

/**
 * Full engine editor — host / port / username / password / tool
 * path override, all in one place. On submit:
 *   1. `updateEngineAction` saves to the DB. Blank `password` keeps
 *      the existing value (no accidental wipe). Blank `tool_path_hint`
 *      clears the override so the agent goes back to auto-discovery.
 *   2. The same action also pushes the full engines snapshot (with
 *      any non-empty hints) to the agent and returns the push result
 *      so we can roll up the multi-stage outcome into a single
 *      toast — DB-only, push-failed, hint-rejected, or full success.
 *
 * Stacks on top of `EngineDetailsDialog`; on save it closes itself
 * and the underlying details dialog rebinds to the refreshed row
 * via its derived `viewingEngine`, so probe data refreshes inline.
 */
function EditEngineDialog({
  engine,
  serverId,
  onClose,
  onSaved,
}: {
  engine: Engine | null;
  serverId: number | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [saving, setSaving] = useState(false);
  const [overridePath, setOverridePath] = useState(false);

  if (!engine || serverId == null) return null;

  // The form is uncontrolled (FormData read by the action). Local
  // state is ONLY needed for the "Add custom tool path" checkbox —
  // when it's off, we don't include `tool_path_hint` in FormData at
  // all, which preserves the existing saved hint (the action skips
  // the column when the field is absent). When it's on, the user
  // can type a new value or leave it blank to CLEAR the existing
  // override.
  return (
    <Dialog
      open={!!engine}
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 capitalize">
            <Pencil className="h-4 w-4 text-primary" />
            Edit {engine.engine} engine
          </DialogTitle>
        </DialogHeader>

        <form
          action={async (formData: FormData) => {
            if (saving) return;
            setSaving(true);
            formData.set("server_id", String(serverId));
            const result = await updateEngineAction(engine.id, formData);
            setSaving(false);

            if ("error" in result) {
              toast.error(result.error);
              return;
            }

            onSaved();

            // Roll the DB write + agent push + hint verification
            // into a single, actionable toast.
            const push = result.push;
            if (!push) {
              toast.success(
                "Saved. Agent isn't linked yet — change will apply on the next push."
              );
            } else if (!push.pushed) {
              toast.warning(
                `Saved, but agent push failed: ${
                  push.reason ?? `HTTP ${push.status}`
                }`
              );
            } else if (push.hintAccepted === false) {
              toast.warning(
                `Saved. Tool path hint rejected by agent: ${
                  push.hintError ?? "see agent warnings"
                }. Agent fell back to its own resolver.`
              );
            } else {
              toast.success("Saved and synced to agent.");
            }
            onClose();
          }}
          className="space-y-4"
        >
          <div className="grid gap-4 grid-cols-2">
            <div className="space-y-2">
              <Label>Host</Label>
              <Input name="host" defaultValue={engine.host} required />
            </div>
            <div className="space-y-2">
              <Label>Port</Label>
              <Input
                name="port"
                type="number"
                min={1}
                max={65535}
                defaultValue={engine.port}
                required
              />
            </div>
          </div>

          <div className="grid gap-4 grid-cols-2">
            <div className="space-y-2">
              <Label>Username</Label>
              <Input
                name="username"
                defaultValue={engine.username}
                required
              />
            </div>
            <div className="space-y-2">
              <Label>
                Password{" "}
                <span className="text-xs font-normal text-muted-foreground">
                  (leave blank to keep current)
                </span>
              </Label>
              <Input
                name="password"
                type="password"
                autoComplete="new-password"
                placeholder="••••••••"
              />
            </div>
          </div>

          <div className="space-y-2 rounded-md border bg-muted/20 p-3">
            <div className="flex items-start gap-2">
              <input
                id="override_tool_path"
                type="checkbox"
                checked={overridePath}
                onChange={(e) => setOverridePath(e.target.checked)}
                className="mt-1 h-4 w-4 rounded border-input"
              />
              <div className="space-y-0.5 min-w-0 flex-1">
                <Label
                  htmlFor="override_tool_path"
                  className="cursor-pointer"
                >
                  Use a custom tool path
                </Label>
                <p className="text-[11px] text-muted-foreground">
                  {engine.tool_path_hint ? (
                    <>
                      Current override:{" "}
                      <code className="bg-background border rounded px-1">
                        {engine.tool_path_hint}
                      </code>
                      . Untick to keep it, or tick &amp; type a new value
                      to change. Submitting with a blank box clears it.
                    </>
                  ) : (
                    <>
                      Off = agent auto-discovers (default). On = type a
                      DIRECTORY containing the CLI binary; blank input
                      clears any saved hint.
                    </>
                  )}
                </p>
              </div>
            </div>

            {overridePath && (
              <div className="pl-6 space-y-1">
                <Input
                  name="tool_path_hint"
                  defaultValue={engine.tool_path_hint ?? ""}
                  placeholder={
                    ENGINE_PATH_PLACEHOLDER[engine.engine] ??
                    "/usr/local/bin"
                  }
                  spellCheck={false}
                  autoCapitalize="none"
                  autoCorrect="off"
                  className="font-mono text-xs"
                />
                <p className="text-[10px] text-muted-foreground">
                  Directory only — no executable name. Example:{" "}
                  <code className="bg-background border rounded px-1">
                    {ENGINE_PATH_PLACEHOLDER[engine.engine] ??
                      "/usr/local/bin"}
                  </code>
                </p>
              </div>
            )}
          </div>

          <input
            type="hidden"
            name="is_active"
            value={String(engine.is_active)}
          />

          <div className="flex justify-end gap-2 pt-2">
            <Button
              type="button"
              variant="outline"
              onClick={onClose}
              disabled={saving}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={saving}>
              {saving && (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              )}
              <Save className="mr-2 h-4 w-4" />
              Save changes
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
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
    <div className="space-y-1">
      <div className="text-xs uppercase tracking-wide text-muted-foreground">
        {label}
      </div>
      <div className="text-sm">{value}</div>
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
 * Visual classification for a row in the backups feed. Driven by
 * status so the user spots problems without reading the text.
 */
type BackupTone = "ok" | "warn" | "error" | "info";

function backupTone(status: string): BackupTone {
  switch (status) {
    case "downloaded":
      return "ok";
    case "available":
    case "assigned":
    case "downloading":
      return "info";
    case "partial":
    case "expired":
      return "warn";
    case "failed":
      return "error";
    default:
      return "info";
  }
}

function ToneIcon({ tone }: { tone: BackupTone }) {
  if (tone === "ok") {
    return <CheckCircle2 className="h-4 w-4 text-emerald-500 shrink-0" />;
  }
  if (tone === "warn") {
    return <AlertTriangle className="h-4 w-4 text-amber-500 shrink-0" />;
  }
  if (tone === "error") {
    return <XCircle className="h-4 w-4 text-destructive shrink-0" />;
  }
  return <Clock className="h-4 w-4 text-muted-foreground shrink-0" />;
}

function statusBadgeVariant(
  status: string
): "default" | "destructive" | "outline" | "secondary" {
  if (status === "failed") return "destructive";
  if (status === "downloaded") return "default";
  if (status === "partial" || status === "expired") return "outline";
  return "secondary";
}

/**
 * One-line summary used inside the agent connection card. Picks the
 * latest entry between the backups table and the failed-jobs table —
 * a fresh "failed" job that never produced a file should outrank an
 * older successful download.
 */
function LastBackupSummary({
  activity,
}: {
  activity:
    | { kind: "backup"; row: BackupItem }
    | { kind: "failed_job"; row: FailedJobItem }
    | null;
}) {
  if (!activity) {
    return <span className="text-xs text-muted-foreground">No backups yet</span>;
  }

  if (activity.kind === "failed_job") {
    const j = activity.row;
    return (
      <div className="space-y-1">
        <div className="flex items-center gap-2">
          <Badge variant="destructive" className="text-[10px]">failed</Badge>
          <span className="text-xs text-muted-foreground">
            {formatDistanceToNow(new Date(j.created_at), { addSuffix: true })}
          </span>
        </div>
        {j.error_message && (
          <div
            className="text-[11px] text-destructive line-clamp-2 wrap-break-word"
            title={j.error_message}
          >
            {j.error_message}
          </div>
        )}
      </div>
    );
  }

  const b = activity.row;
  const tone = backupTone(b.status);
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-2">
        <Badge variant={statusBadgeVariant(b.status)} className="text-[10px]">
          {b.status}
        </Badge>
        <span className="text-xs text-muted-foreground">
          {formatDistanceToNow(new Date(b.created_at), { addSuffix: true })}
        </span>
        <span className="text-[10px] text-muted-foreground">
          {formatBytes(b.file_size)}
        </span>
      </div>
      {tone === "warn" && b.partial_reason && (
        <div
          className="text-[11px] text-amber-600 dark:text-amber-400 line-clamp-2 wrap-break-word"
          title={b.partial_reason}
        >
          {b.partial_reason}
        </div>
      )}
    </div>
  );
}

/**
 * One-line summary of the *next* scheduled backup for this server —
 * pulled straight from `backup_jobs` where status='pending'. We
 * surface dispatcher state (attempts / overdue) so the operator can
 * tell at a glance whether the dispatcher is stuck.
 */
function ScheduledBackupSummary({
  job,
  engineCount,
}: {
  job: ScheduledJobInfo | null;
  engineCount: number;
}) {
  if (!job) {
    if (engineCount === 0) {
      return (
        <span className="text-xs text-muted-foreground italic">
          No engines — daily scheduler skips this server
        </span>
      );
    }
    return (
      <span className="text-xs text-muted-foreground">
        Awaiting next daily run
      </span>
    );
  }

  const due = new Date(job.scheduled_for);
  const overdueMs = Date.now() - due.getTime();
  const overdue = overdueMs > 60_000;
  const triggerLabel = job.triggered_by.replace("_", " ");

  return (
    <div className="space-y-1">
      <div className="flex items-center gap-2 flex-wrap">
        <Badge
          variant={overdue ? "outline" : "secondary"}
          className={
            overdue
              ? "text-[10px] border-amber-500/40 text-amber-600 dark:text-amber-400"
              : "text-[10px]"
          }
        >
          {overdue ? "due now" : "scheduled"}
        </Badge>
        <span className="text-xs">
          {format(due, "MMM d, HH:mm")}
        </span>
        <span className="text-[10px] text-muted-foreground">
          ({formatDistanceToNow(due, { addSuffix: true })})
        </span>
      </div>
      <div className="text-[10px] text-muted-foreground capitalize">
        trigger: {triggerLabel}
        {job.dispatch_attempts > 0 &&
          ` • ${job.dispatch_attempts} dispatch ${
            job.dispatch_attempts === 1 ? "attempt" : "attempts"
          }`}
      </div>
      {job.error_message && (
        <div
          className="text-[11px] text-amber-700 dark:text-amber-400 line-clamp-2 wrap-break-word"
          title={job.error_message}
        >
          {job.error_message}
        </div>
      )}
    </div>
  );
}

/**
 * Right-rail feed merging backup-file rows and failed-job rows into
 * a single chronological list. Errors and warnings get coloured rails
 * and inline reason text so they don't get lost in the noise.
 */
function BackupsPanel({
  backups,
  failedJobs,
  reloading,
  onReload,
}: {
  backups: BackupItem[];
  failedJobs: FailedJobItem[];
  reloading: boolean;
  onReload: () => void;
}) {
  type FeedItem =
    | { kind: "backup"; ts: number; row: BackupItem }
    | { kind: "failed_job"; ts: number; row: FailedJobItem };

  const feed: FeedItem[] = [
    ...backups.map<FeedItem>((b) => ({
      kind: "backup",
      ts: new Date(b.created_at).getTime(),
      row: b,
    })),
    ...failedJobs.map<FeedItem>((j) => ({
      kind: "failed_job",
      ts: new Date(j.created_at).getTime(),
      row: j,
    })),
  ].sort((a, b) => b.ts - a.ts);

  const errorCount =
    failedJobs.length +
    backups.filter((b) => b.status === "failed").length;
  const warnCount = backups.filter(
    (b) => b.status === "partial" || b.status === "expired"
  ).length;

  return (
    <Card className="lg:sticky lg:top-4">
      <CardHeader className="flex flex-row items-start justify-between gap-2 space-y-0">
        <div className="space-y-1">
          <CardTitle className="text-base flex items-center gap-2">
            <Archive className="h-4 w-4 text-primary" />
            Stored Backups
          </CardTitle>
          <p className="text-xs text-muted-foreground">
            Copies reported by connectors after retention (newest first)
          </p>
          <div className="flex items-center gap-2 text-xs">
            <span className="text-muted-foreground">{feed.length} entries</span>
            {errorCount > 0 && (
              <span className="inline-flex items-center gap-1 text-destructive">
                <XCircle className="h-3 w-3" />
                {errorCount} {errorCount === 1 ? "error" : "errors"}
              </span>
            )}
            {warnCount > 0 && (
              <span className="inline-flex items-center gap-1 text-amber-600 dark:text-amber-400">
                <AlertTriangle className="h-3 w-3" />
                {warnCount} {warnCount === 1 ? "warning" : "warnings"}
              </span>
            )}
          </div>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={onReload}
          disabled={reloading}
          title="Refresh backups"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 ${reloading ? "animate-spin" : ""}`}
          />
          <span className="ml-1.5">Reload</span>
        </Button>
      </CardHeader>
      <CardContent className="space-y-2">
        {feed.length === 0 ? (
          <div className="rounded-md border border-dashed bg-muted/10 p-4 text-center text-sm text-muted-foreground">
            No backup activity for this server yet.
          </div>
        ) : (
          <ul className="space-y-2 max-h-[640px] overflow-y-auto pr-1">
            {feed.map((item) =>
              item.kind === "backup" ? (
                <BackupFeedRow key={`b-${item.row.id}`} item={item.row} />
              ) : (
                <FailedJobFeedRow key={`j-${item.row.id}`} item={item.row} />
              )
            )}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

const TONE_RAIL: Record<BackupTone, string> = {
  ok: "border-emerald-500/30 bg-emerald-500/5",
  info: "border-border bg-muted/20",
  warn: "border-amber-500/40 bg-amber-500/5",
  error: "border-destructive/40 bg-destructive/5",
};

function BackupFeedRow({ item }: { item: BackupItem }) {
  const tone = backupTone(item.status);
  return (
    <li
      className={`rounded-md border p-3 text-sm ${TONE_RAIL[tone]}`}
      title={item.file_name}
    >
      <div className="flex items-start gap-2">
        <ToneIcon tone={tone} />
        <div className="flex-1 min-w-0 space-y-1">
          <div className="flex items-center justify-between gap-2">
            <Badge
              variant={statusBadgeVariant(item.status)}
              className="text-[10px] capitalize"
            >
              {item.status}
            </Badge>
            <span className="text-[10px] text-muted-foreground shrink-0">
              {format(new Date(item.created_at), "dd MMM yyyy")}
            </span>
          </div>
          <div className="text-xs font-medium truncate">{item.file_name}</div>
          <div className="flex items-center gap-3 text-[11px] text-muted-foreground">
            <span>{formatBytes(item.file_size)}</span>
          </div>
          {item.storedOn && item.storedOn.length > 0 ? (
            <ul className="space-y-0.5 pt-1">
              {item.storedOn.map((copy) => (
                <li
                  key={copy.collectorId}
                  className="text-[11px] text-muted-foreground"
                >
                  <span className="font-medium text-foreground">
                    {copy.collectorName}
                  </span>
                  {copy.downloadedAt && (
                    <span>
                      {" "}
                      · downloaded{" "}
                      {format(new Date(copy.downloadedAt), "dd MMM yyyy")}
                    </span>
                  )}
                  {!copy.inventorySynced && (
                    <span className="text-amber-600 dark:text-amber-400">
                      {" "}
                      (inventory not synced)
                    </span>
                  )}
                </li>
              ))}
            </ul>
          ) : item.collector_machine_name ? (
            <div className="text-[11px] text-muted-foreground truncate">
              via {item.collector_machine_name}
            </div>
          ) : null}
          {(tone === "warn" || tone === "error") && item.partial_reason && (
            <div
              className={
                tone === "error"
                  ? "text-[11px] text-destructive wrap-break-word"
                  : "text-[11px] text-amber-700 dark:text-amber-400 wrap-break-word"
              }
            >
              {item.partial_reason}
            </div>
          )}
        </div>
      </div>
    </li>
  );
}

/**
 * Phase F — live "Active Jobs" panel on the agent detail page.
 *
 * Shows every job that was in flight when the page rendered, then
 * overlays the SSE snapshot on top so the row state (progress
 * pipeline, byte-accurate upload percent, status badge) ticks
 * forward in real time. Once every watched job reaches a terminal
 * status the SSE feed auto-closes and the rows freeze on their
 * final snapshot.
 *
 * Sticky so the operator can keep an eye on uploads while scrolling
 * through engines / settings / failure history below.
 */
function ActiveJobsPanel({
  initialJobs,
  liveJobs,
  liveStatus,
  liveUpdatedAt,
}: {
  initialJobs: ActiveJobInfo[];
  liveJobs: Map<number, JobLiveEvent>;
  liveStatus: JobLiveStatus;
  liveUpdatedAt: string | null;
}) {
  return (
    <Card className="lg:sticky lg:top-4">
      <CardHeader className="flex flex-row items-center justify-between gap-2 space-y-0">
        <div className="space-y-1">
          <CardTitle className="text-base flex items-center gap-2">
            <Activity className="h-4 w-4 text-primary" />
            Active Jobs
            <Badge variant="secondary" className="text-[10px]">
              {initialJobs.length}
            </Badge>
          </CardTitle>
          <p className="text-[11px] text-muted-foreground">
            Updates every 10s while any job is running.
          </p>
        </div>
        <LiveIndicator status={liveStatus} lastUpdateAt={liveUpdatedAt} />
      </CardHeader>
      <CardContent className="space-y-3">
        {initialJobs.map((seed) => {
          const live = liveJobs.get(seed.id);
          return <ActiveJobRow key={seed.id} seed={seed} live={live} />;
        })}
      </CardContent>
    </Card>
  );
}

const PROGRESS_LABELS: Record<string, string> = {
  queued: "Queued",
  connecting: "Connecting to DB",
  dumping: "Dumping",
  compressing: "Compressing",
  local_ready: "Awaiting upload slot",
  uploading: "Uploading",
  done: "Finalising",
  error: "Reported error",
};

const STATUS_VARIANTS: Record<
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

function ActiveJobRow({
  seed,
  live,
}: {
  seed: ActiveJobInfo;
  live: JobLiveEvent | undefined;
}) {
  // Live snapshot owns everything mutable; seed only provides
  // identifying / first-paint info.
  const status = live?.status ?? seed.status;
  const progressState = live?.progress_state ?? seed.progress_state;
  const progressCurrent = live?.progress_current ?? seed.progress_current;
  const progressMessage = live?.progress_message ?? seed.progress_message;
  const progressUpdatedAt =
    live?.progress_updated_at ?? seed.progress_updated_at;
  const startedAt = live?.started_at ?? seed.started_at;
  const localReadyAt = live?.local_ready_at ?? seed.local_ready_at;
  const uploadPermitAt =
    live?.upload_permit_sent_at ?? seed.upload_permit_sent_at;
  const localSize = live?.local_size_bytes ?? seed.local_size_bytes;
  const errorMessage = live?.error_message ?? seed.error_message;
  const upload = live?.upload ?? null;

  const Icon = statusIcon(status);

  return (
    <div className="rounded-md border bg-muted/20 p-3 space-y-2">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <Badge
          variant={STATUS_VARIANTS[status] ?? "outline"}
          className="inline-flex items-center gap-1 capitalize text-[10px]"
        >
          <Icon
            className={`h-3 w-3 ${status === "running" ? "animate-spin" : ""}`}
          />
          {status.replace(/_/g, " ")}
        </Badge>
        <span className="text-[10px] text-muted-foreground capitalize">
          {seed.triggered_by.replace(/_/g, " ")}
          {seed.triggered_by_user_name && (
            <span className="ml-1">({seed.triggered_by_user_name})</span>
          )}
        </span>
      </div>

      {/* Progress / status line */}
      {status === "uploading" && upload ? (
        <UploadProgressLine upload={upload} totalSize={localSize} />
      ) : status === "local_ready" ? (
        <LocalReadyLine sizeBytes={localSize} />
      ) : progressState ? (
        <ProgressLine
          state={progressState}
          percent={live?.progress_percent ?? seed.progress_percent}
          current={progressCurrent}
        />
      ) : (
        <div className="text-[11px] text-muted-foreground italic">
          Awaiting first agent ping…
        </div>
      )}

      {progressMessage && progressState !== "uploading" && (
        <div className="text-[11px] text-muted-foreground line-clamp-2 wrap-break-word">
          {progressMessage}
        </div>
      )}

      {/* Compact lifecycle timeline */}
      <ActiveLifecycleTimeline
        startedAt={startedAt}
        localReadyAt={localReadyAt}
        uploadPermitAt={uploadPermitAt}
      />

      {errorMessage && (
        <div className="text-[11px] text-amber-700 dark:text-amber-400 wrap-break-word">
          {errorMessage}
        </div>
      )}

      <div className="text-[10px] text-muted-foreground tabular-nums">
        Job <code className="font-mono">{seed.job_id.slice(0, 8)}</code>
        {progressUpdatedAt && (
          <>
            {" "}
            · last agent update{" "}
            {formatDistanceToNow(new Date(progressUpdatedAt), {
              addSuffix: true,
            })}
          </>
        )}
      </div>
    </div>
  );
}

function statusIcon(status: string) {
  switch (status) {
    case "uploading":
      return Upload;
    case "running":
      return RefreshCw;
    case "claimed":
      return Lock;
    case "local_ready":
      return Hourglass;
    case "completed":
      return CheckCircle2;
    case "failed":
      return XCircle;
    case "cancelled":
      return XCircle;
    default:
      return Clock;
  }
}

function UploadProgressLine({
  upload,
  totalSize,
}: {
  upload: NonNullable<JobLiveEvent["upload"]>;
  totalSize: number | null;
}) {
  const totalBytes = upload.expected_size_bytes ?? totalSize ?? null;
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="font-medium inline-flex items-center gap-1.5">
          <Upload className="h-3 w-3 text-primary animate-pulse" />
          {PROGRESS_LABELS.uploading}
        </span>
        <span className="text-muted-foreground tabular-nums">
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
            {formatBytes(upload.uploaded_bytes)} / {formatBytes(totalBytes)}
            <span className="ml-2 text-[10px]">
              ({upload.received_chunks}/{upload.total_chunks} chunks)
            </span>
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

function LocalReadyLine({ sizeBytes }: { sizeBytes: number | null }) {
  return (
    <div className="flex items-center justify-between gap-2 text-xs">
      <span className="font-medium inline-flex items-center gap-1.5">
        <Hourglass className="h-3 w-3 text-muted-foreground" />
        {PROGRESS_LABELS.local_ready}
      </span>
      {sizeBytes != null && (
        <span className="text-muted-foreground tabular-nums">
          local zip {formatBytes(sizeBytes)}
        </span>
      )}
    </div>
  );
}

function ProgressLine({
  state,
  percent,
  current,
}: {
  state: string;
  percent: number | null;
  current: string | null;
}) {
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="font-medium">
          {PROGRESS_LABELS[state] ?? state}
        </span>
        {percent != null && (
          <span className="text-muted-foreground tabular-nums">
            {percent}%
          </span>
        )}
      </div>
      {percent != null && (
        <div className="h-1.5 w-full rounded-full bg-muted overflow-hidden">
          <div
            className={
              state === "error"
                ? "h-full bg-destructive"
                : "h-full bg-primary transition-[width]"
            }
            style={{ width: `${Math.max(0, Math.min(100, percent))}%` }}
          />
        </div>
      )}
      {current && (
        <div
          className="text-[11px] text-muted-foreground line-clamp-1"
          title={current}
        >
          {current}
        </div>
      )}
    </div>
  );
}

/**
 * Three-step compact timeline — Notified → Backup ready → Upload
 * started. Driven entirely by the timestamps we already capture in
 * `backup_jobs`, so there's no extra agent push needed.
 */
function ActiveLifecycleTimeline({
  startedAt,
  localReadyAt,
  uploadPermitAt,
}: {
  startedAt: string | null;
  localReadyAt: string | null;
  uploadPermitAt: string | null;
}) {
  const steps: { label: string; at: string | null }[] = [
    { label: "Started", at: startedAt },
    { label: "Backup ready", at: localReadyAt },
    { label: "Upload now sent", at: uploadPermitAt },
  ];
  return (
    <div className="grid grid-cols-3 gap-2 pt-1">
      {steps.map((s) => (
        <div
          key={s.label}
          className={`rounded-sm border px-2 py-1 text-[10px] leading-tight ${
            s.at
              ? "border-emerald-500/30 bg-emerald-500/5"
              : "border-dashed border-muted-foreground/20 bg-muted/20 text-muted-foreground"
          }`}
        >
          <div className="font-medium">{s.label}</div>
          <div className="text-muted-foreground tabular-nums">
            {s.at
              ? format(new Date(s.at), "HH:mm:ss")
              : "—"}
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * Live-feed health pill — same colour scheme as the jobs page, but
 * sized for the panel header instead of the dashboard title bar.
 */
function LiveIndicator({
  status,
  lastUpdateAt,
}: {
  status: JobLiveStatus;
  lastUpdateAt: string | null;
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
    <div className="inline-flex items-center gap-1.5 text-[10px] text-muted-foreground">
      <Radio className="h-3 w-3" />
      <span
        className={`inline-block h-1.5 w-1.5 rounded-full ${variantByStatus[status]}`}
      />
      <span>{labelByStatus[status]}</span>
      {status === "open" && lastUpdateAt && (
        <span title={lastUpdateAt}>
          · {formatDistanceToNow(new Date(lastUpdateAt), { addSuffix: true })}
        </span>
      )}
    </div>
  );
}

function FailedJobFeedRow({ item }: { item: FailedJobItem }) {
  return (
    <li
      className={`rounded-md border p-3 text-sm ${TONE_RAIL.error}`}
      title={item.job_id}
    >
      <div className="flex items-start gap-2">
        <ToneIcon tone="error" />
        <div className="flex-1 min-w-0 space-y-1">
          <div className="flex items-center justify-between gap-2">
            <Badge variant="destructive" className="text-[10px]">
              job failed
            </Badge>
            <span className="text-[10px] text-muted-foreground shrink-0">
              {formatDistanceToNow(new Date(item.created_at), {
                addSuffix: true,
              })}
            </span>
          </div>
          <div className="text-[11px] text-muted-foreground capitalize">
            triggered: {item.triggered_by.replace("_", " ")}
          </div>
          {item.error_message ? (
            <div className="text-[11px] text-destructive wrap-break-word">
              {item.error_message}
            </div>
          ) : (
            <div className="text-[11px] text-muted-foreground italic">
              No error message recorded
            </div>
          )}
        </div>
      </div>
    </li>
  );
}
