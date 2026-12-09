import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ChevronDown, Clock, Database, ExternalLink, FolderOpen, HardDrive, Inbox, Pencil, RefreshCcw, RotateCcw, Search, Shield, X, } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, } from "@/components/ui/dialog";
import { Input, Textarea } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue, } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { api, } from "@/lib/api";
import { cn, formatBackupDate, formatBytes, formatDateTime, formatRelative, } from "@/lib/utils";
import { useToast } from "@/components/ui/toaster";
const QUICK_LIMIT = 7;
const TIER_ORDER = ["all", "daily", "weekly", "yearly", "expired"];
const TIER_LABEL = {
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
function tierBadgeVariant(tier) {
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
function tierBadgeTitle(tier) {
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
function countByTier(items) {
    const out = {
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
function applyTierFilter(items, f) {
    if (f === "all")
        return items;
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
function matchesServerQuery(row, q) {
    const needle = q.trim().toLowerCase();
    if (!needle)
        return true;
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
function emptyTierMessage(f) {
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
    const [rows, setRows] = useState([]);
    const [overrides, setOverrides] = useState({});
    const [editing, setEditing] = useState(null);
    const [viewingAll, setViewingAll] = useState(null);
    const [expanded, setExpanded] = useState(null);
    const [loading, setLoading] = useState(false);
    const [query, setQuery] = useState("");
    const { push } = useToast();
    const refresh = useCallback(async (force) => {
        setLoading(true);
        try {
            const [srv, ovr] = await Promise.all([
                api.GetServers(force),
                api.GetServerOverrides(),
            ]);
            setRows(Array.isArray(srv) ? srv : []);
            const map = {};
            (Array.isArray(ovr) ? ovr : []).forEach((o) => (map[o.serverId] = o));
            setOverrides(map);
        }
        catch (e) {
            push({
                level: "error",
                title: "Could not load servers",
                body: String(e.message ?? e),
            });
        }
        finally {
            setLoading(false);
        }
    }, [push]);
    useEffect(() => {
        refresh(false);
    }, [refresh]);
    const filteredRows = useMemo(() => rows.filter((r) => matchesServerQuery(r, query)), [rows, query]);
    // Auto-collapse a card the moment its server row gets filtered out,
    // so the expanded panel does not linger as a phantom under a search
    // that no longer matches it.
    useEffect(() => {
        if (expanded !== null &&
            !filteredRows.some((r) => r.serverId === expanded)) {
            setExpanded(null);
        }
    }, [expanded, filteredRows]);
    return (_jsxs("div", { className: "grid gap-6", children: [_jsxs("div", { className: "flex items-center justify-between", children: [_jsxs("div", { children: [_jsx("h2", { className: "text-xl font-semibold", children: "Servers" }), _jsx("p", { className: "text-sm text-muted-foreground", children: "Click a server to see its recent backups. Override retention or priority per server \u2014 anything older than the limit is deleted from disk." })] }), _jsxs(Button, { size: "sm", onClick: () => refresh(true), disabled: loading, children: [_jsx(RefreshCcw, { className: cn("h-4 w-4", loading && "animate-spin") }), "Refresh"] })] }), rows.length > 0 && (_jsxs("div", { className: "relative", children: [_jsx(Search, { className: "pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" }), _jsx(Input, { type: "search", value: query, onChange: (e) => setQuery(e.target.value), placeholder: "Search servers by name, project, or engine\u2026", className: "pl-9 pr-9", "aria-label": "Search servers" }), query && (_jsx("button", { type: "button", onClick: () => setQuery(""), className: "absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground", "aria-label": "Clear search", title: "Clear search", children: _jsx(X, { className: "h-3.5 w-3.5" }) }))] })), rows.length === 0 ? (_jsx(Card, { children: _jsxs(CardContent, { className: "py-10 text-center text-sm text-muted-foreground", children: ["No servers yet. Click ", _jsx("span", { className: "font-medium", children: "Refresh" }), " ", "to load."] }) })) : filteredRows.length === 0 ? (_jsx(Card, { children: _jsxs(CardContent, { className: "py-10 text-center text-sm text-muted-foreground", children: ["No servers match", " ", _jsxs("span", { className: "font-medium text-foreground", children: ["\u201C", query, "\u201D"] }), ".", " ", _jsx("button", { type: "button", onClick: () => setQuery(""), className: "text-primary underline-offset-2 hover:underline", children: "Clear search" }), "."] }) })) : (_jsx("div", { className: "grid gap-3", children: filteredRows.map((r) => (_jsx(ServerCard, { row: r, override: overrides[r.serverId], expanded: expanded === r.serverId, onToggle: () => setExpanded((curr) => (curr === r.serverId ? null : r.serverId)), onEdit: () => setEditing(r), onViewAll: () => setViewingAll(r) }, r.serverId))) })), _jsx(OverrideDialog, { server: editing, existing: editing ? overrides[editing.serverId] ?? null : null, onClose: () => setEditing(null), onSaved: async () => {
                    setEditing(null);
                    await refresh(false);
                } }), _jsx(AllBackupsDialog, { server: viewingAll, onClose: () => setViewingAll(null) })] }));
}
// ---------------------------------------------------------------------------
// ServerCard — one collapsible row per server
// ---------------------------------------------------------------------------
function ServerCard({ row, override, expanded, onToggle, onEdit, onViewAll, }) {
    return (_jsxs(Card, { className: cn("overflow-hidden transition-colors", expanded && "border-primary/40"), children: [_jsxs("button", { type: "button", onClick: onToggle, className: "flex w-full items-center justify-between gap-4 px-5 py-4 text-left hover:bg-muted/30", children: [_jsxs("div", { className: "flex items-center gap-3 min-w-0 flex-1", children: [_jsx("div", { className: cn("grid h-9 w-9 shrink-0 place-items-center rounded-lg", row.thisConnector.downloadedThisBackup
                                    ? "bg-emerald-500/10 text-emerald-400"
                                    : "bg-muted text-muted-foreground"), children: _jsx(Database, { className: "h-4 w-4" }) }), _jsxs("div", { className: "min-w-0 flex-1", children: [_jsxs("div", { className: "flex items-center gap-2 flex-wrap", children: [_jsx("div", { className: "font-medium truncate", children: row.serverName }), row.thisConnector.downloadedThisBackup ? (_jsx(Badge, { variant: "success", children: "latest stored" })) : (_jsx(Badge, { variant: "outline", children: "latest pending" })), override?.retentionDays != null && (_jsxs(Badge, { variant: "info", className: "gap-1", children: [_jsx(Shield, { className: "h-3 w-3" }), "keeps ", override.retentionDays, "d"] }))] }), _jsxs("div", { className: "text-xs text-muted-foreground truncate", children: [row.projectLabel || "—", row.engineSummary && (_jsxs("span", { className: "text-muted-foreground/60", children: [" \u00B7 ", row.engineSummary] }))] })] })] }), _jsxs("div", { className: "hidden sm:flex items-center gap-6 text-right shrink-0", children: [_jsxs("div", { children: [_jsx("div", { className: "text-xs text-muted-foreground", children: "Last backup" }), _jsx("div", { className: "text-sm", children: row.lastBackup ? formatRelative(row.lastBackup.createdAt) : "—" })] }), _jsxs("div", { children: [_jsx("div", { className: "text-xs text-muted-foreground", children: "My copies" }), _jsxs("div", { className: "text-sm tabular-nums", children: [row.thisConnector.totalDownloadsAllTime, " \u00B7", " ", formatBytes(row.thisConnector.totalSizeBytesAllTime)] })] })] }), _jsxs("div", { className: "flex items-center gap-1 shrink-0", children: [_jsx(Button, { variant: "ghost", size: "icon", onClick: (e) => {
                                    e.stopPropagation();
                                    onEdit();
                                }, title: "Edit retention / priority", children: _jsx(Pencil, { className: "h-4 w-4" }) }), _jsx(ChevronDown, { className: cn("h-4 w-4 text-muted-foreground transition-transform", expanded && "rotate-180") })] })] }), expanded && (_jsx("div", { className: "border-t border-border/60 bg-muted/10 px-5 py-4", children: _jsx(ServerExpanded, { row: row, onViewAll: onViewAll }) }))] }));
}
// ---------------------------------------------------------------------------
// ServerExpanded — Downloaded / Pending tabs with last 7 entries
// ---------------------------------------------------------------------------
function ServerExpanded({ row, onViewAll, }) {
    const [downloaded, setDownloaded] = useState([]);
    const [pending, setPending] = useState([]);
    const [meta, setMeta] = useState(null);
    const [loading, setLoading] = useState(true);
    // Tier filter: "all" shows the most recent QUICK_LIMIT rows; the
    // tier-specific filters show every matching row (counts are bounded
    // by the configured policy: ≤30 daily, ≤12 weekly, ≤36 yearly).
    const [filter, setFilter] = useState("all");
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
        }
        catch (e) {
            push({
                level: "error",
                title: "Could not load backups",
                body: String(e.message ?? e),
            });
        }
        finally {
            setLoading(false);
        }
    }, [row.serverId, push]);
    useEffect(() => {
        load();
    }, [load]);
    const counts = useMemo(() => countByTier(downloaded), [downloaded]);
    const filtered = useMemo(() => applyTierFilter(downloaded, filter), [downloaded, filter]);
    // For the default "All" view we still slice to QUICK_LIMIT so the
    // inline panel stays compact — power users open "View all" for the
    // full list. Tier-specific filters skip the slice because the user
    // explicitly asked for that bucket.
    const showLimit = filter === "all" ? QUICK_LIMIT : undefined;
    return (_jsx("div", { className: "grid gap-3", children: _jsxs(Tabs, { defaultValue: "downloaded", children: [_jsxs("div", { className: "flex flex-wrap items-center justify-between gap-2", children: [_jsxs(TabsList, { children: [_jsxs(TabsTrigger, { value: "downloaded", className: "gap-1.5", children: [_jsx(HardDrive, { className: "h-3.5 w-3.5" }), "Downloaded", _jsx("span", { className: "ml-1 rounded bg-muted px-1.5 py-0.5 text-[10px] tabular-nums", children: downloaded.length })] }), _jsxs(TabsTrigger, { value: "pending", className: "gap-1.5", children: [_jsx(Inbox, { className: "h-3.5 w-3.5" }), "Pending", _jsx("span", { className: "ml-1 rounded bg-muted px-1.5 py-0.5 text-[10px] tabular-nums", children: pending.length })] })] }), _jsxs("div", { className: "flex items-center gap-2 text-xs text-muted-foreground", children: [meta && (_jsxs("span", { className: "inline-flex items-center gap-1", children: [_jsx(Shield, { className: "h-3 w-3" }), meta.hasOverride
                                            ? `Override: keep ${meta.effectiveRetentionDays} days`
                                            : `Default: keep ${meta.effectiveRetentionDays} days`] })), _jsxs(Button, { size: "sm", variant: "outline", onClick: onViewAll, children: [_jsx(ExternalLink, { className: "h-3.5 w-3.5" }), "View all"] })] })] }), _jsx(TabsContent, { value: "downloaded", children: _jsxs("div", { className: "grid gap-2", children: [_jsx(TierFilterChips, { counts: counts, value: filter, onChange: setFilter }), _jsx(BackupList, { items: filtered, loading: loading, emptyMessage: emptyTierMessage(filter), showLimit: showLimit, onActionSucceeded: load })] }) }), _jsx(TabsContent, { value: "pending", children: _jsx(PendingList, { items: pending, loading: loading, emptyMessage: "Nothing pending for this server." }) })] }) }));
}
// ---------------------------------------------------------------------------
// TierFilterChips — All / Daily / Weekly / Yearly / Expired pill row
// ---------------------------------------------------------------------------
//
// Used on the inline server panel and inside AllBackupsDialog. We
// lay them out as small chips (rather than a Select) because the
// option count is fixed at five and the active filter is at-a-glance
// information that drives the list below.
function TierFilterChips({ counts, value, onChange, }) {
    return (_jsx("div", { className: "flex flex-wrap items-center gap-1", children: TIER_ORDER.map((id) => {
            const active = value === id;
            const count = counts[id];
            // Chips for empty tiers stay clickable so the operator can
            // explicitly confirm "yes, no weeklys" without us silently
            // hiding the option. They render dimmed.
            const dim = !active && count === 0;
            return (_jsxs("button", { type: "button", onClick: () => onChange(id), className: cn("inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] transition-colors", active
                    ? "border-primary/60 bg-primary/15 text-primary"
                    : "border-border/60 bg-background/60 text-muted-foreground hover:bg-muted/40", dim && "opacity-50"), title: `${TIER_LABEL[id]}: ${count} ${count === 1 ? "backup" : "backups"}`, children: [_jsx("span", { children: TIER_LABEL[id] }), _jsx("span", { className: "rounded bg-muted px-1 py-px text-[10px] tabular-nums text-foreground/80", children: count })] }, id));
        }) }));
}
// ---------------------------------------------------------------------------
// BackupList — recent downloaded backups (used inline and inside the dialog)
// ---------------------------------------------------------------------------
function BackupList({ items, loading, emptyMessage, showLimit, onActionSucceeded, }) {
    if (loading) {
        return (_jsx("div", { className: "py-6 text-center text-xs text-muted-foreground", children: "Loading\u2026" }));
    }
    if (items.length === 0) {
        return (_jsx("div", { className: "py-6 text-center text-xs text-muted-foreground", children: emptyMessage }));
    }
    const visible = showLimit ? items.slice(0, showLimit) : items;
    return (_jsx("ul", { className: "divide-y divide-border/40 rounded-md border border-border/40 bg-background/40", children: visible.map((h) => (_jsx(BackupRow, { item: h, onAction: onActionSucceeded }, h.id))) }));
}
function BackupRow({ item, onAction, }) {
    const { push } = useToast();
    const onDisk = !!item.filePath && !item.purgedAt;
    const reveal = async () => {
        try {
            await api.OpenInExplorer(item.filePath);
        }
        catch (e) {
            push({
                level: "error",
                title: "Could not open Explorer",
                body: String(e.message ?? e),
            });
            onAction?.();
        }
    };
    const openFile = async () => {
        try {
            await api.OpenFile(item.filePath);
        }
        catch (e) {
            push({
                level: "error",
                title: "Could not open file",
                body: String(e.message ?? e),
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
    const titleTooltip = `Created ${formatDateTime(item.backupCreatedAt || item.downloadedAt)} · Downloaded ${formatDateTime(item.downloadedAt)}`;
    return (_jsxs("li", { className: "flex flex-wrap items-center gap-3 px-3 py-2.5", children: [_jsxs("div", { className: "min-w-0 flex-1", children: [_jsxs("div", { className: "flex items-center gap-2 text-sm", children: [_jsx(Clock, { className: "h-3.5 w-3.5 shrink-0 text-muted-foreground" }), _jsx("span", { className: "truncate font-medium tabular-nums", title: titleTooltip, children: titleDate }), item.purgedAt ? (_jsx(Badge, { variant: "outline", className: "text-[10px]", children: "Purged" })) : !item.filePath ? (_jsx(Badge, { variant: "outline", className: "text-[10px]", children: "No file" })) : item.tier ? (_jsx(Badge, { variant: tierBadgeVariant(item.tier), className: "text-[10px] capitalize", title: tierBadgeTitle(item.tier), children: item.tier })) : null] }), _jsxs("div", { className: "mt-0.5 flex items-center gap-2 text-xs text-muted-foreground", children: [_jsx("span", { className: "shrink-0 tabular-nums", children: formatBytes(item.fileSize) }), item.filePath && (_jsxs(_Fragment, { children: [_jsx("span", { className: "shrink-0", children: "\u00B7" }), _jsx("span", { className: "truncate font-mono", title: item.filePath, children: item.filePath })] }))] })] }), _jsxs("div", { className: "flex items-center gap-1", children: [_jsxs(Button, { size: "sm", variant: "ghost", onClick: reveal, disabled: !onDisk, title: "Open in Explorer", children: [_jsx(FolderOpen, { className: "h-4 w-4" }), _jsx("span", { className: "hidden md:inline", children: "Explorer" })] }), _jsxs(Button, { size: "sm", variant: "ghost", onClick: openFile, disabled: !onDisk, title: "Open with default app", children: [_jsx(ExternalLink, { className: "h-4 w-4" }), _jsx("span", { className: "hidden md:inline", children: "Open" })] })] })] }));
}
// ---------------------------------------------------------------------------
// PendingList — queue rows that have not finished yet
// ---------------------------------------------------------------------------
function PendingList({ items, loading, emptyMessage, }) {
    if (loading) {
        return (_jsx("div", { className: "py-6 text-center text-xs text-muted-foreground", children: "Loading\u2026" }));
    }
    if (items.length === 0) {
        return (_jsx("div", { className: "py-6 text-center text-xs text-muted-foreground", children: emptyMessage }));
    }
    return (_jsx("ul", { className: "divide-y divide-border/40 rounded-md border border-border/40 bg-background/40", children: items.map((q) => (_jsx("li", { className: "flex flex-wrap items-center gap-3 px-3 py-2.5", children: _jsxs("div", { className: "min-w-0 flex-1", children: [_jsxs("div", { className: "flex items-center gap-2 text-sm", children: [_jsx("span", { className: "truncate font-medium", children: q.fileName }), _jsx(Badge, { variant: pendingBadge(q.state), className: "text-[10px]", children: q.state }), _jsx(Badge, { variant: "outline", className: "text-[10px]", children: q.priority })] }), _jsxs("div", { className: "mt-0.5 flex items-center gap-2 text-xs text-muted-foreground", children: [_jsx(Clock, { className: "h-3 w-3" }), "queued ", formatRelative(q.enqueuedAt), _jsx("span", { children: "\u00B7" }), _jsx("span", { className: "tabular-nums", children: formatBytes(q.fileSize) }), q.attempts > 0 && (_jsxs(_Fragment, { children: [_jsx("span", { children: "\u00B7" }), _jsxs("span", { children: ["attempts ", q.attempts] })] }))] }), q.lastError && (_jsx("div", { className: "mt-1 truncate text-[11px] text-red-400", children: q.lastError }))] }) }, q.backupId))) }));
}
function pendingBadge(s) {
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
function AllBackupsDialog({ server, onClose, }) {
    const [data, setData] = useState(null);
    const [loading, setLoading] = useState(false);
    const [filter, setFilter] = useState("all");
    const { push } = useToast();
    const load = useCallback(async () => {
        if (!server)
            return;
        setLoading(true);
        try {
            const res = await api.GetServerBackups(server.serverId, 0);
            setData(res);
        }
        catch (e) {
            push({
                level: "error",
                title: "Could not load backups",
                body: String(e.message ?? e),
            });
        }
        finally {
            setLoading(false);
        }
    }, [server, push]);
    useEffect(() => {
        if (server) {
            load();
        }
        else {
            setData(null);
            setFilter("all");
        }
    }, [server, load]);
    const allItems = data?.items ?? [];
    const counts = useMemo(() => countByTier(allItems), [allItems]);
    const filtered = useMemo(() => applyTierFilter(allItems, filter), [allItems, filter]);
    return (_jsx(Dialog, { open: !!server, onOpenChange: (o) => !o && onClose(), children: _jsxs(DialogContent, { className: "max-w-3xl", children: [_jsxs(DialogHeader, { children: [_jsxs(DialogTitle, { children: ["All backups \u00B7 ", server?.serverName] }), _jsxs(DialogDescription, { children: ["Every backup currently on disk for this server.", " ", data && (_jsxs(_Fragment, { children: [data.totalCount, " file", data.totalCount === 1 ? "" : "s", " \u00B7", " ", "Daily ", data.hasOverride ? "override" : "default", " ", data.effectiveRetentionDays, "d \u00B7 Weekly", " ", data.weeklyRetentionCount, " \u00B7 Yearly", " ", data.yearlyRetentionSlots, "."] }))] })] }), _jsxs("div", { className: "grid gap-2", children: [_jsx(TierFilterChips, { counts: counts, value: filter, onChange: setFilter }), _jsx("div", { className: "max-h-[60vh] overflow-y-auto", children: _jsx(BackupList, { items: filtered, loading: loading, emptyMessage: emptyTierMessage(filter), onActionSucceeded: load }) })] }), _jsx(DialogFooter, { children: _jsx(Button, { variant: "outline", onClick: onClose, children: "Close" }) })] }) }));
}
// ---------------------------------------------------------------------------
// OverrideDialog — retention / priority / notes per server
// ---------------------------------------------------------------------------
function OverrideDialog({ server, existing, onClose, onSaved, }) {
    const { push } = useToast();
    const [retentionMode, setRetentionMode] = useState(existing?.retentionDays != null ? "custom" : "inherit");
    const [retentionDays, setRetentionDays] = useState(existing?.retentionDays ?? 7);
    const [priority, setPriority] = useState(existing?.priorityOverride ?? "inherit");
    const [notes, setNotes] = useState(existing?.notes ?? "");
    const [busy, setBusy] = useState(false);
    useEffect(() => {
        if (server) {
            setRetentionMode(existing?.retentionDays != null ? "custom" : "inherit");
            setRetentionDays(existing?.retentionDays ?? 7);
            setPriority(existing?.priorityOverride ?? "inherit");
            setNotes(existing?.notes ?? "");
        }
    }, [server, existing]);
    const save = useMemo(() => async () => {
        if (!server)
            return;
        setBusy(true);
        try {
            await api.SetServerOverride({
                serverId: server.serverId,
                serverName: server.serverName,
                retentionDays: retentionMode === "custom" ? retentionDays : null,
                priorityOverride: priority === "inherit" ? null : priority,
                notes,
                updatedAt: new Date().toISOString(),
            });
            push({ level: "success", title: "Override saved" });
            onSaved();
        }
        catch (e) {
            push({
                level: "error",
                title: "Save failed",
                body: String(e.message ?? e),
            });
        }
        finally {
            setBusy(false);
        }
    }, [server, retentionMode, retentionDays, priority, notes, onSaved, push]);
    const clear = async () => {
        if (!server)
            return;
        setBusy(true);
        try {
            await api.ClearServerOverride(server.serverId);
            push({ level: "info", title: "Override cleared" });
            onSaved();
        }
        catch (e) {
            push({
                level: "error",
                title: "Clear failed",
                body: String(e.message ?? e),
            });
        }
        finally {
            setBusy(false);
        }
    };
    return (_jsx(Dialog, { open: !!server, onOpenChange: (o) => !o && onClose(), children: _jsxs(DialogContent, { children: [_jsxs(DialogHeader, { children: [_jsx(DialogTitle, { children: server?.serverName }), _jsxs(DialogDescription, { children: ["Override settings for this server. Clear to inherit global defaults (currently set from ", _jsx("span", { className: "font-medium", children: "Settings \u2192 Retention" }), ")."] })] }), _jsxs("div", { className: "grid gap-4", children: [_jsxs("div", { className: "grid gap-2", children: [_jsx(Label, { children: "Daily retention" }), _jsxs(Select, { value: retentionMode, onValueChange: (v) => setRetentionMode(v), children: [_jsx(SelectTrigger, { children: _jsx(SelectValue, {}) }), _jsxs(SelectContent, { children: [_jsx(SelectItem, { value: "inherit", children: "Inherit global default" }), _jsx(SelectItem, { value: "custom", children: "Custom (per-server)" })] })] }), retentionMode === "custom" && (_jsxs("div", { className: "flex items-center gap-2", children: [_jsx(Input, { type: "number", min: 1, max: 30, value: retentionDays, onChange: (e) => setRetentionDays(Number(e.target.value)) }), _jsx("span", { className: "text-sm text-muted-foreground", children: "days" })] })), _jsx("p", { className: "text-xs text-muted-foreground", children: "Overrides the daily-tier window only. The weekly (Sunday) and yearly (monthly anchor) tiers always follow the global Settings." })] }), _jsxs("div", { className: "grid gap-2", children: [_jsx(Label, { children: "Priority override" }), _jsxs(Select, { value: priority, onValueChange: (v) => setPriority(v), children: [_jsx(SelectTrigger, { children: _jsx(SelectValue, {}) }), _jsxs(SelectContent, { children: [_jsx(SelectItem, { value: "inherit", children: "Inherit from server" }), _jsx(SelectItem, { value: "high", children: "High" }), _jsx(SelectItem, { value: "normal", children: "Normal" }), _jsx(SelectItem, { value: "low", children: "Low" })] })] })] }), _jsxs("div", { className: "grid gap-2", children: [_jsx(Label, { htmlFor: "notes", children: "Notes" }), _jsx(Textarea, { id: "notes", value: notes, onChange: (e) => setNotes(e.target.value), placeholder: "e.g. critical production DB, keep 90 days" })] })] }), _jsxs(DialogFooter, { children: [existing && (_jsxs(Button, { variant: "ghost", onClick: clear, disabled: busy, children: [_jsx(RotateCcw, { className: "h-4 w-4" }), " Clear override"] })), _jsx(Button, { variant: "outline", onClick: onClose, disabled: busy, children: "Cancel" }), _jsx(Button, { onClick: save, disabled: busy, children: "Save" })] })] }) }));
}
