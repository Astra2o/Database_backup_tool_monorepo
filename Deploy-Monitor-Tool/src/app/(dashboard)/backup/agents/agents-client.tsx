"use client";

import { useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@/components/ui/tabs";
import {
  Bot,
  HeartPulse,
  Loader2,
  KeyRound,
  Search,
  ExternalLink,
  Database,
  Copy,
  Trash2,
  Eye,
  Clock,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  Archive,
  ArchiveRestore,
  PowerOff,
} from "lucide-react";
import {
  checkAgentHealthAction,
  generateAgentKeyAction,
  getPendingActivationKeyAction,
  revokePendingAgentAction,
  restoreAgentAction,
} from "@/actions/agents";
import { toast } from "sonner";
import { format, formatDistanceToNow } from "date-fns";
import { useRouter } from "next/navigation";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { InstallGuide } from "./install-guide";

interface AgentRow {
  id: number;
  agent_id: string;
  hostname: string;
  is_active: boolean;
  last_seen_at: string | null;
  token_hash: string | null;
  endpoint_url: string | null;
  cert_fingerprint: string | null;
  created_at: string;
  /** Archive timestamp. Non-null = soft-deleted (Archived tab). */
  deleted_at: string | null;
  /** MySQL boolean (0|1) — pending row still has a recoverable key. */
  has_pending_key: 0 | 1 | boolean;
  server_id: number | null;
  server_name: string | null;
  project_label: string | null;
  retention_type: string | null;
  server_is_active: boolean | null;
  engine_count: number;
  next_scheduled_at: string | null;
  next_scheduled_status: string | null;
  last_backup_at: string | null;
  last_backup_status: string | null;
}

function lastBackupBadgeVariant(
  status: string | null
): "default" | "destructive" | "outline" | "secondary" {
  if (!status) return "outline";
  if (status === "downloaded") return "default";
  if (status === "failed") return "destructive";
  if (status === "partial" || status === "expired") return "outline";
  return "secondary";
}

function LastBackupCell({
  ts,
  status,
}: {
  ts: string | null;
  status: string | null;
}) {
  if (!ts) {
    return <span className="text-xs text-muted-foreground">No backups yet</span>;
  }
  const Icon =
    status === "downloaded"
      ? CheckCircle2
      : status === "failed"
      ? XCircle
      : status === "partial" || status === "expired"
      ? AlertTriangle
      : Clock;
  const iconClass =
    status === "downloaded"
      ? "text-emerald-500"
      : status === "failed"
      ? "text-destructive"
      : status === "partial" || status === "expired"
      ? "text-amber-500"
      : "text-muted-foreground";
  return (
    <div className="flex items-start gap-1.5">
      <Icon className={`h-3.5 w-3.5 mt-0.5 shrink-0 ${iconClass}`} />
      <div className="space-y-0.5 min-w-0">
        <Badge
          variant={lastBackupBadgeVariant(status)}
          className="text-[10px] capitalize"
        >
          {status ?? "unknown"}
        </Badge>
        <div className="text-[11px] text-muted-foreground">
          {formatDistanceToNow(new Date(ts), { addSuffix: true })}
        </div>
      </div>
    </div>
  );
}

function NextScheduledCell({
  ts,
  engineCount,
}: {
  ts: string | null;
  engineCount: number;
}) {
  if (!ts) {
    if (engineCount === 0) {
      return (
        <span
          className="text-xs text-muted-foreground italic"
          title="Server has no engines configured — daily scheduler skips it."
        >
          —
        </span>
      );
    }
    return (
      <span
        className="text-xs text-muted-foreground"
        title="No pending job. Next daily run will create one at backup_schedule_time."
      >
        Awaiting daily run
      </span>
    );
  }
  const due = new Date(ts);
  const overdue = due.getTime() < Date.now() - 60_000;
  return (
    <div className="space-y-0.5">
      <div className="flex items-center gap-1.5 text-xs">
        <Clock
          className={`h-3 w-3 ${overdue ? "text-amber-500" : "text-muted-foreground"}`}
        />
        <span className={overdue ? "font-medium text-amber-600 dark:text-amber-400" : ""}>
          {format(due, "MMM d, HH:mm")}
        </span>
      </div>
      <div className="text-[11px] text-muted-foreground">
        {overdue ? "due now" : formatDistanceToNow(due, { addSuffix: true })}
      </div>
    </div>
  );
}

export function AgentsClient({
  agents,
  monitoolUrl,
}: {
  agents: AgentRow[];
  /**
   * Public URL of this Monitool, resolved server-side from env. May
   * be empty in dev — we then fall back to `window.location.origin`
   * inside the install-guide dialog.
   */
  monitoolUrl: string;
}) {
  const [checkingId, setCheckingId] = useState<number | null>(null);
  const [search, setSearch] = useState("");
  const [generating, setGenerating] = useState(false);
  const [generatedKey, setGeneratedKey] = useState<string | null>(null);
  const [showKeyModal, setShowKeyModal] = useState(false);
  const [keyModalReused, setKeyModalReused] = useState(false);
  const [revokingId, setRevokingId] = useState<number | null>(null);
  const [copyingId, setCopyingId] = useState<number | null>(null);
  const [restoringId, setRestoringId] = useState<number | null>(null);
  const router = useRouter();

  async function handleGenerateKey() {
    setGenerating(true);
    const result = await generateAgentKeyAction();
    setGenerating(false);
    if ("error" in result) {
      toast.error(result.error);
      return;
    }
    setGeneratedKey(result.activationKey!);
    setKeyModalReused(!!result.reused);
    setShowKeyModal(true);
    if (result.reused) {
      toast.info(
        "An activation key is already pending — showing the existing one."
      );
    }
    router.refresh();
  }

  async function handleViewPendingKey(agent: AgentRow) {
    setCopyingId(agent.id);
    const result = await getPendingActivationKeyAction(agent.id);
    setCopyingId(null);
    if ("error" in result) {
      toast.error(result.error);
      return;
    }
    setGeneratedKey(result.activationKey);
    setKeyModalReused(true);
    setShowKeyModal(true);
  }

  async function handleCopyPendingKey(agent: AgentRow) {
    setCopyingId(agent.id);
    const result = await getPendingActivationKeyAction(agent.id);
    setCopyingId(null);
    if ("error" in result) {
      toast.error(result.error);
      return;
    }
    try {
      await navigator.clipboard.writeText(result.activationKey);
      toast.success("Activation key copied");
    } catch {
      toast.error("Clipboard blocked — opening dialog instead");
      setGeneratedKey(result.activationKey);
      setKeyModalReused(true);
      setShowKeyModal(true);
    }
  }

  async function handleRestoreAgent(agent: AgentRow) {
    setRestoringId(agent.id);
    const result = await restoreAgentAction(agent.id);
    setRestoringId(null);
    if ("error" in result) {
      toast.error(result.error);
      return;
    }
    toast.success(
      `${agent.hostname} restored. Open it to re-create a server.`
    );
    router.refresh();
  }

  async function handleRevokePending(agent: AgentRow) {
    if (
      !confirm(
        "Revoke this pending activation key? You'll be able to generate a new one afterwards."
      )
    ) {
      return;
    }
    setRevokingId(agent.id);
    const result = await revokePendingAgentAction(agent.id);
    setRevokingId(null);
    if ("error" in result) {
      toast.error(result.error);
      return;
    }
    toast.success("Pending key revoked");
    router.refresh();
  }

  async function checkHealth(agent: AgentRow, e: React.MouseEvent) {
    e.stopPropagation();
    e.preventDefault();
    setCheckingId(agent.id);
    const result = await checkAgentHealthAction(agent.id);
    setCheckingId(null);

    if (result.ok) {
      toast.success(`${agent.hostname} is online`);
      router.refresh();
    } else {
      const detail = result.status
        ? `${result.error} (HTTP ${result.status})`
        : result.error;
      toast.error(`${agent.hostname} unreachable: ${detail}`);
    }
  }

  const filtered = agents.filter((a) => {
    if (!search) return true;
    const term = search.toLowerCase();
    return (
      a.hostname.toLowerCase().includes(term) ||
      (a.server_name && a.server_name.toLowerCase().includes(term)) ||
      (a.project_label && a.project_label.toLowerCase().includes(term)) ||
      a.agent_id.toLowerCase().includes(term)
    );
  });

  // Three-way partition. Archived agents are excluded from Registered &
  // Pending so the operator sees a clean "live" workspace and can deal
  // with cleanup separately in the Archived tab.
  const archived = filtered.filter((a) => a.deleted_at !== null);
  const live = filtered.filter((a) => a.deleted_at === null);
  const registered = live.filter((a) => a.token_hash !== null);
  const pending = live.filter((a) => a.token_hash === null);
  const hasPendingAcrossAll = agents.some(
    (a) => a.token_hash === null && a.deleted_at === null
  );

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Server Agents</h1>
          <p className="text-muted-foreground">
            Servers, their backup agents, and database engine configurations —
            all in one place.
          </p>
        </div>
        <Button
          onClick={handleGenerateKey}
          disabled={generating}
          title={
            hasPendingAcrossAll
              ? "An activation key is already pending. Clicking will show the existing key."
              : undefined
          }
        >
          {generating ? (
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          ) : (
            <KeyRound className="mr-2 h-4 w-4" />
          )}
          {hasPendingAcrossAll ? "Show Pending Key" : "Generate Activation Key"}
        </Button>
      </div>

      <div className="flex items-center gap-3">
        <div className="relative max-w-xs flex-1">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            placeholder="Search by hostname, server, project..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="pl-9"
          />
        </div>
        <span className="text-sm text-muted-foreground">
          {filtered.length} agent(s)
        </span>
      </div>

      <Tabs defaultValue="registered" className="w-full">
        <TabsList className="grid w-[560px] grid-cols-3">
          <TabsTrigger value="registered">
            Registered ({registered.length})
          </TabsTrigger>
          <TabsTrigger value="pending">Pending Keys ({pending.length})</TabsTrigger>
          <TabsTrigger value="archived">Archived ({archived.length})</TabsTrigger>
        </TabsList>

        <TabsContent value="registered" className="pt-2">
          <Card>
            <CardHeader>
              <CardTitle className="text-base flex items-center gap-2">
                <Bot className="h-4 w-4 text-primary" /> Registered Server
                Agents ({registered.length})
              </CardTitle>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Server / Hostname</TableHead>
                    <TableHead>Project</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="text-center">Engines</TableHead>
                    <TableHead>Last Backup</TableHead>
                    <TableHead>Next Scheduled</TableHead>
                    <TableHead>Last Health Check</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {registered.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={8} className="h-24 text-center">
                        No registered server agents yet. Click{" "}
                        <span className="font-medium">Add Server Agent</span>{" "}
                        to onboard one.
                      </TableCell>
                    </TableRow>
                  ) : (
                    registered.map((agent) => {
                      const detailHref = `/backup/agents/${agent.id}`;
                      return (
                        <TableRow
                          key={agent.id}
                          className="cursor-pointer hover:bg-muted/50"
                          onClick={() => router.push(detailHref)}
                        >
                          <TableCell className="font-medium">
                            <Link
                              href={detailHref}
                              className="hover:underline flex items-center gap-1"
                              onClick={(e) => e.stopPropagation()}
                            >
                              {agent.server_name ?? agent.hostname}
                              <ExternalLink className="h-3 w-3 text-muted-foreground" />
                            </Link>
                            <div className="text-xs text-muted-foreground">
                              {agent.server_name ? agent.hostname : "(no server linked)"}
                            </div>
                          </TableCell>
                          <TableCell>
                            {agent.project_label ? (
                              <Badge variant="outline">{agent.project_label}</Badge>
                            ) : (
                              <span className="text-muted-foreground">—</span>
                            )}
                          </TableCell>
                          <TableCell>
                            <Badge
                              variant={agent.is_active ? "default" : "outline"}
                              className={
                                agent.is_active
                                  ? "w-fit"
                                  : "w-fit border-amber-500/40 text-amber-600 dark:text-amber-400 inline-flex items-center gap-1"
                              }
                              title={
                                agent.is_active
                                  ? undefined
                                  : "Manually deactivated — scheduler & dispatcher skip this agent"
                              }
                            >
                              {!agent.is_active && (
                                <PowerOff className="h-3 w-3" />
                              )}
                              {agent.is_active ? "Active" : "Deactivated"}
                            </Badge>
                          </TableCell>
                          <TableCell className="text-center">
                            <div className="inline-flex items-center gap-1.5 text-sm">
                              <Database className="h-3.5 w-3.5 text-muted-foreground" />
                              <span className="font-medium">{agent.engine_count}</span>
                            </div>
                          </TableCell>
                          <TableCell>
                            <LastBackupCell
                              ts={agent.last_backup_at}
                              status={agent.last_backup_status}
                            />
                          </TableCell>
                          <TableCell>
                            <NextScheduledCell
                              ts={agent.next_scheduled_at}
                              engineCount={agent.engine_count}
                            />
                          </TableCell>
                          <TableCell>
                            {agent.last_seen_at ? (
                              <div className="space-y-0.5">
                                <div className="text-xs">
                                  {format(
                                    new Date(agent.last_seen_at),
                                    "MMM d, HH:mm"
                                  )}
                                </div>
                                <div className="text-[11px] text-muted-foreground">
                                  {formatDistanceToNow(
                                    new Date(agent.last_seen_at),
                                    { addSuffix: true }
                                  )}
                                </div>
                              </div>
                            ) : (
                              <span className="text-xs text-muted-foreground">
                                Never checked
                              </span>
                            )}
                          </TableCell>
                          <TableCell className="text-right">
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={(e) => checkHealth(agent, e)}
                              disabled={
                                checkingId === agent.id || !agent.endpoint_url
                              }
                            >
                              {checkingId === agent.id ? (
                                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <HeartPulse className="mr-1.5 h-3.5 w-3.5" />
                              )}
                              Check Health
                            </Button>
                          </TableCell>
                        </TableRow>
                      );
                    })
                  )}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="pending" className="pt-2">
          <Card>
            <CardHeader>
              <CardTitle className="text-base flex items-center gap-2">
                <KeyRound className="h-4 w-4 text-amber-500" /> Pending
                Activations ({pending.length})
              </CardTitle>
              <p className="text-xs text-muted-foreground pt-1">
                Only one pending key can exist at a time. Copy it here as often
                as needed — it will be cleared automatically when the agent
                connects.
              </p>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Server</TableHead>
                    <TableHead>Project</TableHead>
                    <TableHead>Agent ID</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Created</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {pending.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={6} className="h-24 text-center">
                        No pending activation keys.
                      </TableCell>
                    </TableRow>
                  ) : (
                    pending.map((agent) => {
                      const canCopy = !!agent.has_pending_key;
                      const isCopying = copyingId === agent.id;
                      const isRevoking = revokingId === agent.id;
                      return (
                        <TableRow key={agent.id}>
                          <TableCell className="font-medium">
                            {agent.server_name ?? (
                              <span className="text-muted-foreground italic">
                                {agent.hostname}
                              </span>
                            )}
                          </TableCell>
                          <TableCell>
                            {agent.project_label ? (
                              <Badge variant="outline">
                                {agent.project_label}
                              </Badge>
                            ) : (
                              <span className="text-muted-foreground">—</span>
                            )}
                          </TableCell>
                          <TableCell>
                            <code className="text-xs bg-muted px-1.5 py-0.5 rounded text-muted-foreground">
                              {agent.agent_id.slice(0, 8)}...
                            </code>
                          </TableCell>
                          <TableCell>
                            <Badge
                              variant="outline"
                              className="text-amber-500 border-amber-500/30 bg-amber-500/10"
                            >
                              Awaiting Activation
                            </Badge>
                          </TableCell>
                          <TableCell className="text-muted-foreground text-sm">
                            {format(
                              new Date(agent.created_at),
                              "MMM d, yyyy HH:mm"
                            )}
                          </TableCell>
                          <TableCell className="text-right">
                            <div className="flex items-center justify-end gap-1">
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => handleCopyPendingKey(agent)}
                                disabled={!canCopy || isCopying || isRevoking}
                                title={
                                  canCopy
                                    ? "Copy activation key to clipboard"
                                    : "Plaintext key is no longer recoverable — revoke and regenerate."
                                }
                              >
                                {isCopying ? (
                                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                                ) : (
                                  <Copy className="mr-1.5 h-3.5 w-3.5" />
                                )}
                                Copy Key
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon"
                                className="h-8 w-8"
                                onClick={() => handleViewPendingKey(agent)}
                                disabled={!canCopy || isCopying || isRevoking}
                                title="Show key and registration command"
                              >
                                <Eye className="h-3.5 w-3.5" />
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon"
                                className="h-8 w-8"
                                onClick={() => handleRevokePending(agent)}
                                disabled={isRevoking || isCopying}
                                title="Revoke this pending key"
                              >
                                {isRevoking ? (
                                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                ) : (
                                  <Trash2 className="h-3.5 w-3.5 text-destructive" />
                                )}
                              </Button>
                            </div>
                          </TableCell>
                        </TableRow>
                      );
                    })
                  )}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="archived" className="pt-2">
          <Card>
            <CardHeader>
              <CardTitle className="text-base flex items-center gap-2">
                <Archive className="h-4 w-4 text-muted-foreground" /> Archived
                Agents ({archived.length})
              </CardTitle>
              <p className="text-xs text-muted-foreground pt-1">
                Soft-deleted agents. The scheduler and dispatcher skip them,
                but historical backups remain — any file a connector hasn&apos;t
                downloaded yet is still served until pickup. Restore an agent
                to bring it back into rotation (you&apos;ll need to re-create
                its server afterwards).
              </p>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Hostname</TableHead>
                    <TableHead>Last Linked Server</TableHead>
                    <TableHead>Project</TableHead>
                    <TableHead>Last Backup</TableHead>
                    <TableHead>Archived At</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {archived.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={6} className="h-24 text-center">
                        No archived agents.
                      </TableCell>
                    </TableRow>
                  ) : (
                    archived.map((agent) => {
                      const isRestoring = restoringId === agent.id;
                      const detailHref = `/backup/agents/${agent.id}`;
                      return (
                        <TableRow key={agent.id}>
                          <TableCell className="font-medium">
                            <Link
                              href={detailHref}
                              className="hover:underline flex items-center gap-1"
                            >
                              {agent.hostname}
                              <ExternalLink className="h-3 w-3 text-muted-foreground" />
                            </Link>
                            <code className="text-[10px] text-muted-foreground">
                              {agent.agent_id.slice(0, 8)}...
                            </code>
                          </TableCell>
                          <TableCell className="text-muted-foreground">
                            {agent.server_name ?? (
                              <span className="italic text-xs">
                                (none)
                              </span>
                            )}
                          </TableCell>
                          <TableCell>
                            {agent.project_label ? (
                              <Badge variant="outline">
                                {agent.project_label}
                              </Badge>
                            ) : (
                              <span className="text-muted-foreground">—</span>
                            )}
                          </TableCell>
                          <TableCell>
                            <LastBackupCell
                              ts={agent.last_backup_at}
                              status={agent.last_backup_status}
                            />
                          </TableCell>
                          <TableCell className="text-muted-foreground text-sm">
                            {agent.deleted_at
                              ? format(
                                  new Date(agent.deleted_at),
                                  "MMM d, yyyy HH:mm"
                                )
                              : "—"}
                          </TableCell>
                          <TableCell className="text-right">
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => handleRestoreAgent(agent)}
                              disabled={isRestoring}
                            >
                              {isRestoring ? (
                                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <ArchiveRestore className="mr-1.5 h-3.5 w-3.5" />
                              )}
                              Restore
                            </Button>
                          </TableCell>
                        </TableRow>
                      );
                    })
                  )}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      <Dialog open={showKeyModal} onOpenChange={setShowKeyModal}>
        {/*
          The install guide is tall — override the default `sm:max-w-sm`
          to a wider, scrollable shell so all 6 steps fit without
          forcing the user to scroll the page underneath the modal.
        */}
        <DialogContent className="sm:max-w-3xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              {keyModalReused
                ? "Pending Activation — Server Installation Guide"
                : "Activation Key Generated — Server Installation Guide"}
            </DialogTitle>
            <DialogDescription>
              {keyModalReused
                ? "This key is still waiting for an agent to register. Follow the steps below on the target Linux server, or just re-copy the key if you already started."
                : "Run these steps in order on the target Linux server. The activation key is single-use — it disappears from the Pending tab once the agent connects."}
            </DialogDescription>
          </DialogHeader>
          {generatedKey && (
            <div className="space-y-4">
              <div className="space-y-2">
                <label className="text-xs uppercase tracking-wide text-muted-foreground">
                  Activation Key
                </label>
                <div className="flex items-center gap-2">
                  <Input
                    value={generatedKey}
                    readOnly
                    className="font-mono bg-muted"
                  />
                  <Button
                    variant="outline"
                    size="icon"
                    onClick={() => {
                      navigator.clipboard.writeText(generatedKey);
                      toast.success("Key copied");
                    }}
                  >
                    <Copy className="h-4 w-4" />
                  </Button>
                </div>
              </div>
              <InstallGuide
                // Prefer the env-configured public URL so the curl /
                // register commands point at the right host even if
                // the admin is browsing via localhost or ngrok. Only
                // fall back to the browser origin if no env var was
                // set (typical in dev).
                monitoolUrl={
                  monitoolUrl ||
                  (typeof window !== "undefined"
                    ? window.location.origin
                    : "")
                }
                activationKey={generatedKey}
              />
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
