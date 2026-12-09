import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ChevronDown,
  Clock,
  Database,
  ExternalLink,
  FolderOpen,
  HardDrive,
  Inbox,
  Pencil,
  RefreshCcw,
  RotateCcw,
  Search,
  Shield,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input, Textarea } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  api,
  type BackupTier,
  type HistoryItem,
  type Priority,
  type QueueItem,
  type ServerBackupsResult,
  type ServerOverride,
  type ServerRow,
} from "@/lib/api";
import {
  cn,
  formatBackupDate,
  formatBytes,
  formatDateTime,
  formatRelative,
} from "@/lib/utils";
import { useToast } from "@/components/ui/toaster";

const QUICK_LIMIT = 7;

// "all" includes every on-disk row (every tier + expired). Other
// values filter to a single tier. Mirrors retention.Tier* constants
// on the Go side.
type TierFilter = "all" | BackupTier;

const TIER_ORDER: TierFilter[] = ["all", "daily", "weekly", "yearly", "expired"];

const TIER_LABEL: Record<TierFilter, string> = {
  all: "All",
  daily: "Daily",
  weekly: "Weekly",
  yearly: "Yearly",
  expired: "Expired",
};

// tierBadgeVariant maps a tier label to one of our existing Badge
// variants. We keep "expired" subtle (outline) because the file is
// still on disk until the next retention sweep — it is not an error
// state, just "this row no longer wins any tier".
function tierBadgeVariant(
  tier: BackupTier
): "default" | "outline" | "secondary" | "destructive" | "warning" | "info" | "success" {
  switch (tier) {
    case "daily":
      return "info";
    case "weekly":
      return "success";
    case "yearly":
      return "warning";
    case "expired":
      return "outline";
  }
}

// tierBadgeTitle is the tooltip shown on hover. Plain English so the
// operator does not need the docs open.
function tierBadgeTitle(tier: BackupTier): string {
  switch (tier) {
    case "daily":
      return "Within the daily retention window — kept on disk.";
    case "weekly":
      return "Sunday backup kept by the weekly tier (Saturday/Monday is used as fallback when Sunday is missing).";
    case "yearly":
      return "Monthly anchor kept by the yearly tier.";
    case "expired":
      return "No tier currently keeps this row — it will be purged on the next sweep.";
  }
}

// countByTier returns a map suitable for the filter chip labels.
// Each row contributes to its own tier and to "all". Rows without a
// tier (purged or never-on-disk) only contribute to "all" — they are
// surfaced under the "All" tab and labelled separately by BackupRow.
function countByTier(items: HistoryItem[]): Record<TierFilter, number> {
  const out: Record<TierFilter, number> = {
    all: items.length,
    daily: 0,
    weekly: 0,
    yearly: 0,
    expired: 0,
  };
  for (const it of items) {
    if (it.tier && it.tier in out) {
      out[it.tier]++;
    }
  }
  return out;
}

function applyTierFilter(items: HistoryItem[], f: TierFilter): HistoryItem[] {
  if (f === "all") return items;
  return items.filter((it) => it.tier === f);
}

// matchesServerQuery is the predicate behind the search box on the
// Servers page. It is case-insensitive and matches against any of
// the human-readable identifiers we already display on the card —
// server name, project label, engine summary. Numeric serverId is
// also included so an operator who has the ID handy can paste it.
//
// An empty / whitespace-only query matches everything, so the caller
// can use this helper without first checking for empty input.
function matchesServerQuery(row: ServerRow, q: string): boolean {
  const needle = q.trim().toLowerCase();
  if (!needle) return true;
  const haystack = [
    row.serverName,
    row.projectLabel,
    row.engineSummary,
    String(row.serverId),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return haystack.includes(needle);
}

function emptyTierMessage(f: TierFilter): string {
  switch (f) {
    case "all":
      return "No downloaded backups on disk yet.";
    case "daily":
      return "No backups in the daily window yet.";
    case "weekly":
      return "No Sunday backups have been kept yet for this server.";
    case "yearly":
      return "No monthly anchor backups yet — these accumulate over months.";
    case "expired":
      return "Nothing is currently marked expired. The next sweep would not delete anything.";
  }
}

export function ServersPage() {
  const [rows, setRows] = useState<ServerRow[]>([]);
  const [overrides, setOverrides] = useState<Record<number, ServerOverride>>({});
  const [editing, setEditing] = useState<ServerRow | null>(null);
  const [viewingAll, setViewingAll] = useState<ServerRow | null>(null);
  const [expanded, setExpanded] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const { push } = useToast();

  const refresh = useCallback(
    async (force: boolean) => {
      setLoading(true);
      try {
        const [srv, ovr] = await Promise.all([
          api.GetServers(force),
          api.GetServerOverrides(),
        ]);
        setRows(Array.isArray(srv) ? srv : []);
        const map: Record<number, ServerOverride> = {};
        (Array.isArray(ovr) ? ovr : []).forEach((o) => (map[o.serverId] = o));
        setOverrides(map);
      } catch (e) {
        push({
          level: "error",
          title: "Could not load servers",
          body: String((e as Error).message ?? e),
        });
      } finally {
        setLoading(false);
      }
    },
    [push]
  );

  useEffect(() => {
    refresh(false);
  }, [refresh]);

  const filteredRows = useMemo(
    () => rows.filter((r) => matchesServerQuery(r, query)),
    [rows, query]
  );

  // Auto-collapse a card the moment its server row gets filtered out,
  // so the expanded panel does not linger as a phantom under a search
  // that no longer matches it.
  useEffect(() => {
    if (
      expanded !== null &&
      !filteredRows.some((r) => r.serverId === expanded)
    ) {
      setExpanded(null);
    }
  }, [expanded, filteredRows]);

  return (
    <div className="grid gap-6">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-xl font-semibold">Servers</h2>
          <p className="text-sm text-muted-foreground">
            Click a server to see its recent backups. Override retention or
            priority per server — anything older than the limit is deleted from
            disk.
          </p>
        </div>
        <Button size="sm" onClick={() => refresh(true)} disabled={loading}>
          <RefreshCcw className={cn("h-4 w-4", loading && "animate-spin")} />
          Refresh
        </Button>
      </div>

      {rows.length > 0 && (
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search servers by name, project, or engine…"
            className="pl-9 pr-9"
            aria-label="Search servers"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
              aria-label="Clear search"
              title="Clear search"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      )}

      {rows.length === 0 ? (
        <Card>
          <CardContent className="py-10 text-center text-sm text-muted-foreground">
            No servers yet. Click <span className="font-medium">Refresh</span>{" "}
            to load.
          </CardContent>
        </Card>
      ) : filteredRows.length === 0 ? (
        <Card>
          <CardContent className="py-10 text-center text-sm text-muted-foreground">
            No servers match{" "}
            <span className="font-medium text-foreground">“{query}”</span>.{" "}
            <button
              type="button"
              onClick={() => setQuery("")}
              className="text-primary underline-offset-2 hover:underline"
            >
              Clear search
            </button>
            .
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-3">
          {filteredRows.map((r) => (
            <ServerCard
              key={r.serverId}
              row={r}
              override={overrides[r.serverId]}
              expanded={expanded === r.serverId}
              onToggle={() =>
                setExpanded((curr) => (curr === r.serverId ? null : r.serverId))
              }
              onEdit={() => setEditing(r)}
              onViewAll={() => setViewingAll(r)}
            />
          ))}
        </div>
      )}

      <OverrideDialog
        server={editing}
        existing={editing ? overrides[editing.serverId] ?? null : null}
        onClose={() => setEditing(null)}
        onSaved={async () => {
          setEditing(null);
          await refresh(false);
        }}
      />

      <AllBackupsDialog
        server={viewingAll}
        onClose={() => setViewingAll(null)}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// ServerCard — one collapsible row per server
// ---------------------------------------------------------------------------

function ServerCard({
  row,
  override,
  expanded,
  onToggle,
  onEdit,
  onViewAll,
}: {
  row: ServerRow;
  override?: ServerOverride;
  expanded: boolean;
  onToggle: () => void;
  onEdit: () => void;
  onViewAll: () => void;
}) {
  return (
    <Card className={cn("overflow-hidden transition-colors", expanded && "border-primary/40")}>
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full items-center justify-between gap-4 px-5 py-4 text-left hover:bg-muted/30"
      >
        <div className="flex items-center gap-3 min-w-0 flex-1">
          <div
            className={cn(
              "grid h-9 w-9 shrink-0 place-items-center rounded-lg",
              row.thisConnector.downloadedThisBackup
                ? "bg-emerald-500/10 text-emerald-400"
                : "bg-muted text-muted-foreground"
            )}
          >
            <Database className="h-4 w-4" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 flex-wrap">
              <div className="font-medium truncate">{row.serverName}</div>
              {row.thisConnector.downloadedThisBackup ? (
                <Badge variant="success">latest stored</Badge>
              ) : (
                <Badge variant="outline">latest pending</Badge>
              )}
              {override?.retentionDays != null && (
                <Badge variant="info" className="gap-1">
                  <Shield className="h-3 w-3" />
                  keeps {override.retentionDays}d
                </Badge>
              )}
            </div>
            <div className="text-xs text-muted-foreground truncate">
              {row.projectLabel || "—"}
              {row.engineSummary && (
                <span className="text-muted-foreground/60"> · {row.engineSummary}</span>
              )}
            </div>
          </div>
        </div>
        <div className="hidden sm:flex items-center gap-6 text-right shrink-0">
          <div>
            <div className="text-xs text-muted-foreground">Last backup</div>
            <div className="text-sm">
              {row.lastBackup ? formatRelative(row.lastBackup.createdAt) : "—"}
            </div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">My copies</div>
            <div className="text-sm tabular-nums">
              {row.thisConnector.totalDownloadsAllTime} ·{" "}
              {formatBytes(row.thisConnector.totalSizeBytesAllTime)}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <Button
            variant="ghost"
            size="icon"
            onClick={(e) => {
              e.stopPropagation();
              onEdit();
            }}
            title="Edit retention / priority"
          >
            <Pencil className="h-4 w-4" />
          </Button>
          <ChevronDown
            className={cn(
              "h-4 w-4 text-muted-foreground transition-transform",
              expanded && "rotate-180"
            )}
          />
        </div>
      </button>
      {expanded && (
        <div className="border-t border-border/60 bg-muted/10 px-5 py-4">
          <ServerExpanded row={row} onViewAll={onViewAll} />
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// ServerExpanded — Downloaded / Pending tabs with last 7 entries
// ---------------------------------------------------------------------------

function ServerExpanded({
  row,
  onViewAll,
}: {
  row: ServerRow;
  onViewAll: () => void;
}) {
  const [downloaded, setDownloaded] = useState<HistoryItem[]>([]);
  const [pending, setPending] = useState<QueueItem[]>([]);
  const [meta, setMeta] = useState<ServerBackupsResult | null>(null);
  const [loading, setLoading] = useState(true);
  // Tier filter: "all" shows the most recent QUICK_LIMIT rows; the
  // tier-specific filters show every matching row (counts are bounded
  // by the configured policy: ≤30 daily, ≤12 weekly, ≤36 yearly).
  const [filter, setFilter] = useState<TierFilter>("all");
  const { push } = useToast();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      // Fetch all rows so the tier filter has the full population to
      // count and filter against. Server-side cap is 1000 — plenty
      // for any single server's on-disk backups.
      const [hist, pend] = await Promise.all([
        api.GetServerBackups(row.serverId, 0),
        api.GetServerPendingBackups(row.serverId),
      ]);
      setMeta(hist);
      setDownloaded(Array.isArray(hist?.items) ? hist.items : []);
      setPending(Array.isArray(pend) ? pend : []);
    } catch (e) {
      push({
        level: "error",
        title: "Could not load backups",
        body: String((e as Error).message ?? e),
      });
    } finally {
      setLoading(false);
    }
  }, [row.serverId, push]);

  useEffect(() => {
    load();
  }, [load]);

  const counts = useMemo(() => countByTier(downloaded), [downloaded]);
  const filtered = useMemo(
    () => applyTierFilter(downloaded, filter),
    [downloaded, filter]
  );
  // For the default "All" view we still slice to QUICK_LIMIT so the
  // inline panel stays compact — power users open "View all" for the
  // full list. Tier-specific filters skip the slice because the user
  // explicitly asked for that bucket.
  const showLimit = filter === "all" ? QUICK_LIMIT : undefined;

  return (
    <div className="grid gap-3">
      <Tabs defaultValue="downloaded">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <TabsList>
            <TabsTrigger value="downloaded" className="gap-1.5">
              <HardDrive className="h-3.5 w-3.5" />
              Downloaded
              <span className="ml-1 rounded bg-muted px-1.5 py-0.5 text-[10px] tabular-nums">
                {downloaded.length}
              </span>
            </TabsTrigger>
            <TabsTrigger value="pending" className="gap-1.5">
              <Inbox className="h-3.5 w-3.5" />
              Pending
              <span className="ml-1 rounded bg-muted px-1.5 py-0.5 text-[10px] tabular-nums">
                {pending.length}
              </span>
            </TabsTrigger>
          </TabsList>
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            {meta && (
              <span className="inline-flex items-center gap-1">
                <Shield className="h-3 w-3" />
                {meta.hasOverride
                  ? `Override: keep ${meta.effectiveRetentionDays} days`
                  : `Default: keep ${meta.effectiveRetentionDays} days`}
              </span>
            )}
            <Button size="sm" variant="outline" onClick={onViewAll}>
              <ExternalLink className="h-3.5 w-3.5" />
              View all
            </Button>
          </div>
        </div>

        <TabsContent value="downloaded">
          <div className="grid gap-2">
            <TierFilterChips
              counts={counts}
              value={filter}
              onChange={setFilter}
            />
            <BackupList
              items={filtered}
              loading={loading}
              emptyMessage={emptyTierMessage(filter)}
              showLimit={showLimit}
              onActionSucceeded={load}
            />
          </div>
        </TabsContent>

        <TabsContent value="pending">
          <PendingList
            items={pending}
            loading={loading}
            emptyMessage="Nothing pending for this server."
          />
        </TabsContent>
      </Tabs>
    </div>
  );
}

// ---------------------------------------------------------------------------
// TierFilterChips — All / Daily / Weekly / Yearly / Expired pill row
// ---------------------------------------------------------------------------
//
// Used on the inline server panel and inside AllBackupsDialog. We
// lay them out as small chips (rather than a Select) because the
// option count is fixed at five and the active filter is at-a-glance
// information that drives the list below.

function TierFilterChips({
  counts,
  value,
  onChange,
}: {
  counts: Record<TierFilter, number>;
  value: TierFilter;
  onChange: (next: TierFilter) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-1">
      {TIER_ORDER.map((id) => {
        const active = value === id;
        const count = counts[id];
        // Chips for empty tiers stay clickable so the operator can
        // explicitly confirm "yes, no weeklys" without us silently
        // hiding the option. They render dimmed.
        const dim = !active && count === 0;
        return (
          <button
            key={id}
            type="button"
            onClick={() => onChange(id)}
            className={cn(
              "inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] transition-colors",
              active
                ? "border-primary/60 bg-primary/15 text-primary"
                : "border-border/60 bg-background/60 text-muted-foreground hover:bg-muted/40",
              dim && "opacity-50"
            )}
            title={`${TIER_LABEL[id]}: ${count} ${count === 1 ? "backup" : "backups"}`}
          >
            <span>{TIER_LABEL[id]}</span>
            <span className="rounded bg-muted px-1 py-px text-[10px] tabular-nums text-foreground/80">
              {count}
            </span>
          </button>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// BackupList — recent downloaded backups (used inline and inside the dialog)
// ---------------------------------------------------------------------------

function BackupList({
  items,
  loading,
  emptyMessage,
  showLimit,
  onActionSucceeded,
}: {
  items: HistoryItem[];
  loading: boolean;
  emptyMessage: string;
  showLimit?: number;
  onActionSucceeded?: () => void;
}) {
  if (loading) {
    return (
      <div className="py-6 text-center text-xs text-muted-foreground">
        Loading…
      </div>
    );
  }
  if (items.length === 0) {
    return (
      <div className="py-6 text-center text-xs text-muted-foreground">
        {emptyMessage}
      </div>
    );
  }
  const visible = showLimit ? items.slice(0, showLimit) : items;
  return (
    <ul className="divide-y divide-border/40 rounded-md border border-border/40 bg-background/40">
      {visible.map((h) => (
        <BackupRow key={h.id} item={h} onAction={onActionSucceeded} />
      ))}
    </ul>
  );
}

function BackupRow({
  item,
  onAction,
}: {
  item: HistoryItem;
  onAction?: () => void;
}) {
  const { push } = useToast();
  const onDisk = !!item.filePath && !item.purgedAt;

  const reveal = async () => {
    try {
      await api.OpenInExplorer(item.filePath);
    } catch (e) {
      push({
        level: "error",
        title: "Could not open Explorer",
        body: String((e as Error).message ?? e),
      });
      onAction?.();
    }
  };
  const openFile = async () => {
    try {
      await api.OpenFile(item.filePath);
    } catch (e) {
      push({
        level: "error",
        title: "Could not open file",
        body: String((e as Error).message ?? e),
      });
      onAction?.();
    }
  };

  // The backup creation date is the headline — it's what an operator
  // actually scans the list for ("did Tuesday's backup land?"). The
  // file path on the subtitle line already carries the filename, so
  // we don't repeat it as its own field. Day-only format ("10 Jun
  // 2026") since multiple backups per day share the same headline
  // and the exact timestamp is available in the date tooltip.
  const titleDate = formatBackupDate(item.backupCreatedAt || item.downloadedAt);
  const titleTooltip = `Created ${formatDateTime(
    item.backupCreatedAt || item.downloadedAt
  )} · Downloaded ${formatDateTime(item.downloadedAt)}`;
  return (
    <li className="flex flex-wrap items-center gap-3 px-3 py-2.5">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 text-sm">
          <Clock className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <span
            className="truncate font-medium tabular-nums"
            title={titleTooltip}
          >
            {titleDate}
          </span>
          {item.purgedAt ? (
            <Badge variant="outline" className="text-[10px]">Purged</Badge>
          ) : !item.filePath ? (
            <Badge variant="outline" className="text-[10px]">No file</Badge>
          ) : item.tier ? (
            <Badge
              variant={tierBadgeVariant(item.tier)}
              className="text-[10px] capitalize"
              title={tierBadgeTitle(item.tier)}
            >
              {item.tier}
            </Badge>
          ) : null}
        </div>
        <div className="mt-0.5 flex items-center gap-2 text-xs text-muted-foreground">
          <span className="shrink-0 tabular-nums">{formatBytes(item.fileSize)}</span>
          {item.filePath && (
            <>
              <span className="shrink-0">·</span>
              <span
                className="truncate font-mono"
                title={item.filePath}
              >
                {item.filePath}
              </span>
            </>
          )}
        </div>
      </div>
      <div className="flex items-center gap-1">
        <Button
          size="sm"
          variant="ghost"
          onClick={reveal}
          disabled={!onDisk}
          title="Open in Explorer"
        >
          <FolderOpen className="h-4 w-4" />
          <span className="hidden md:inline">Explorer</span>
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={openFile}
          disabled={!onDisk}
          title="Open with default app"
        >
          <ExternalLink className="h-4 w-4" />
          <span className="hidden md:inline">Open</span>
        </Button>
      </div>
    </li>
  );
}

// ---------------------------------------------------------------------------
// PendingList — queue rows that have not finished yet
// ---------------------------------------------------------------------------

function PendingList({
  items,
  loading,
  emptyMessage,
}: {
  items: QueueItem[];
  loading: boolean;
  emptyMessage: string;
}) {
  if (loading) {
    return (
      <div className="py-6 text-center text-xs text-muted-foreground">
        Loading…
      </div>
    );
  }
  if (items.length === 0) {
    return (
      <div className="py-6 text-center text-xs text-muted-foreground">
        {emptyMessage}
      </div>
    );
  }
  return (
    <ul className="divide-y divide-border/40 rounded-md border border-border/40 bg-background/40">
      {items.map((q) => (
        <li key={q.backupId} className="flex flex-wrap items-center gap-3 px-3 py-2.5">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 text-sm">
              <span className="truncate font-medium">{q.fileName}</span>
              <Badge variant={pendingBadge(q.state)} className="text-[10px]">
                {q.state}
              </Badge>
              <Badge variant="outline" className="text-[10px]">
                {q.priority}
              </Badge>
            </div>
            <div className="mt-0.5 flex items-center gap-2 text-xs text-muted-foreground">
              <Clock className="h-3 w-3" />
              queued {formatRelative(q.enqueuedAt)}
              <span>·</span>
              <span className="tabular-nums">{formatBytes(q.fileSize)}</span>
              {q.attempts > 0 && (
                <>
                  <span>·</span>
                  <span>attempts {q.attempts}</span>
                </>
              )}
            </div>
            {q.lastError && (
              <div className="mt-1 truncate text-[11px] text-red-400">
                {q.lastError}
              </div>
            )}
          </div>
        </li>
      ))}
    </ul>
  );
}

function pendingBadge(
  s: QueueItem["state"]
): "default" | "outline" | "secondary" | "destructive" | "warning" | "info" | "success" {
  switch (s) {
    case "queued":
      return "outline";
    case "downloading":
      return "info";
    case "verifying":
    case "confirming":
      return "secondary";
    case "failed":
      return "destructive";
    case "revoked":
      return "warning";
    case "completed":
      return "success";
  }
}

// ---------------------------------------------------------------------------
// AllBackupsDialog — full per-server downloaded backup list with paths
// ---------------------------------------------------------------------------

function AllBackupsDialog({
  server,
  onClose,
}: {
  server: ServerRow | null;
  onClose: () => void;
}) {
  const [data, setData] = useState<ServerBackupsResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [filter, setFilter] = useState<TierFilter>("all");
  const { push } = useToast();

  const load = useCallback(async () => {
    if (!server) return;
    setLoading(true);
    try {
      const res = await api.GetServerBackups(server.serverId, 0);
      setData(res);
    } catch (e) {
      push({
        level: "error",
        title: "Could not load backups",
        body: String((e as Error).message ?? e),
      });
    } finally {
      setLoading(false);
    }
  }, [server, push]);

  useEffect(() => {
    if (server) {
      load();
    } else {
      setData(null);
      setFilter("all");
    }
  }, [server, load]);

  const allItems = data?.items ?? [];
  const counts = useMemo(() => countByTier(allItems), [allItems]);
  const filtered = useMemo(
    () => applyTierFilter(allItems, filter),
    [allItems, filter]
  );

  return (
    <Dialog open={!!server} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>All backups · {server?.serverName}</DialogTitle>
          <DialogDescription>
            Every backup currently on disk for this server.{" "}
            {data && (
              <>
                {data.totalCount} file{data.totalCount === 1 ? "" : "s"} ·{" "}
                Daily {data.hasOverride ? "override" : "default"}{" "}
                {data.effectiveRetentionDays}d · Weekly{" "}
                {data.weeklyRetentionCount} · Yearly{" "}
                {data.yearlyRetentionSlots}.
              </>
            )}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-2">
          <TierFilterChips
            counts={counts}
            value={filter}
            onChange={setFilter}
          />
          <div className="max-h-[60vh] overflow-y-auto">
            <BackupList
              items={filtered}
              loading={loading}
              emptyMessage={emptyTierMessage(filter)}
              onActionSucceeded={load}
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// OverrideDialog — retention / priority / notes per server
// ---------------------------------------------------------------------------

function OverrideDialog({
  server,
  existing,
  onClose,
  onSaved,
}: {
  server: ServerRow | null;
  existing: ServerOverride | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { push } = useToast();
  const [retentionMode, setRetentionMode] = useState<"inherit" | "custom">(
    existing?.retentionDays != null ? "custom" : "inherit"
  );
  const [retentionDays, setRetentionDays] = useState<number>(
    existing?.retentionDays ?? 7
  );
  const [priority, setPriority] = useState<"inherit" | Priority>(
    (existing?.priorityOverride as Priority) ?? "inherit"
  );
  const [notes, setNotes] = useState(existing?.notes ?? "");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (server) {
      setRetentionMode(existing?.retentionDays != null ? "custom" : "inherit");
      setRetentionDays(existing?.retentionDays ?? 7);
      setPriority((existing?.priorityOverride as Priority) ?? "inherit");
      setNotes(existing?.notes ?? "");
    }
  }, [server, existing]);

  const save = useMemo(
    () => async () => {
      if (!server) return;
      setBusy(true);
      try {
        await api.SetServerOverride({
          serverId: server.serverId,
          serverName: server.serverName,
          retentionDays:
            retentionMode === "custom" ? retentionDays : null,
          priorityOverride:
            priority === "inherit" ? null : (priority as Priority),
          notes,
          updatedAt: new Date().toISOString(),
        });
        push({ level: "success", title: "Override saved" });
        onSaved();
      } catch (e) {
        push({
          level: "error",
          title: "Save failed",
          body: String((e as Error).message ?? e),
        });
      } finally {
        setBusy(false);
      }
    },
    [server, retentionMode, retentionDays, priority, notes, onSaved, push]
  );

  const clear = async () => {
    if (!server) return;
    setBusy(true);
    try {
      await api.ClearServerOverride(server.serverId);
      push({ level: "info", title: "Override cleared" });
      onSaved();
    } catch (e) {
      push({
        level: "error",
        title: "Clear failed",
        body: String((e as Error).message ?? e),
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={!!server} onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{server?.serverName}</DialogTitle>
          <DialogDescription>
            Override settings for this server. Clear to inherit global defaults
            (currently set from <span className="font-medium">Settings → Retention</span>).
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-4">
          <div className="grid gap-2">
            <Label>Daily retention</Label>
            <Select
              value={retentionMode}
              onValueChange={(v) => setRetentionMode(v as "inherit" | "custom")}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="inherit">Inherit global default</SelectItem>
                <SelectItem value="custom">Custom (per-server)</SelectItem>
              </SelectContent>
            </Select>
            {retentionMode === "custom" && (
              <div className="flex items-center gap-2">
                <Input
                  type="number"
                  min={1}
                  max={30}
                  value={retentionDays}
                  onChange={(e) => setRetentionDays(Number(e.target.value))}
                />
                <span className="text-sm text-muted-foreground">days</span>
              </div>
            )}
            <p className="text-xs text-muted-foreground">
              Overrides the daily-tier window only. The weekly (Sunday) and
              yearly (monthly anchor) tiers always follow the global Settings.
            </p>
          </div>

          <div className="grid gap-2">
            <Label>Priority override</Label>
            <Select
              value={priority}
              onValueChange={(v) => setPriority(v as "inherit" | Priority)}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="inherit">Inherit from server</SelectItem>
                <SelectItem value="high">High</SelectItem>
                <SelectItem value="normal">Normal</SelectItem>
                <SelectItem value="low">Low</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div className="grid gap-2">
            <Label htmlFor="notes">Notes</Label>
            <Textarea
              id="notes"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="e.g. critical production DB, keep 90 days"
            />
          </div>
        </div>

        <DialogFooter>
          {existing && (
            <Button variant="ghost" onClick={clear} disabled={busy}>
              <RotateCcw className="h-4 w-4" /> Clear override
            </Button>
          )}
          <Button variant="outline" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={save} disabled={busy}>
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
