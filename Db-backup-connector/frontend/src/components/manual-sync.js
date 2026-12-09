import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { useCallback, useEffect, useState } from "react";
import { CloudDownload, RefreshCcw, Server, History } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle, } from "@/components/ui/card";
import { useToast } from "@/components/ui/toaster";
import { api, onEvent } from "@/lib/api";
import { formatRelative } from "@/lib/utils";
/**
 * Manual Sync card.
 *
 * The auto-poller runs every 2 minutes (configurable) and stops fetching
 * the full /pending-backups list when the pendingHash is unchanged. This
 * card surfaces the server's view of "how many backups are waiting for
 * you" plus an explicit "Pull from server" button that bypasses the
 * hash cache and re-downloads the authoritative pending list.
 *
 * It does NOT call /poll on every render — the backend persists the
 * latest summary in poll_state, so we just read the cached value here
 * and refresh when a Sync button is clicked or when the discovery loop
 * emits a status update.
 */
export function ManualSync() {
    const [summary, setSummary] = useState(null);
    const [busy, setBusy] = useState("none");
    const { push } = useToast();
    const load = useCallback(async () => {
        try {
            const s = await api.GetServerSummary();
            setSummary(s);
        }
        catch {
            /* not ready */
        }
    }, []);
    useEffect(() => {
        load();
        // Refresh whenever the discovery loop reports a successful poll
        // (status events get emitted from runPoller via setStatus).
        const off = onEvent("connection:status", load);
        // Cheap periodic re-read in case events were missed.
        const id = window.setInterval(load, 15_000);
        return () => {
            off();
            window.clearInterval(id);
        };
    }, [load]);
    const syncNow = async () => {
        setBusy("poll");
        try {
            await api.ForcePoll();
            push({ level: "info", title: "Sync complete" });
            await load();
        }
        catch (e) {
            push({
                level: "error",
                title: "Sync failed",
                body: String(e.message ?? e),
            });
        }
        finally {
            setBusy("none");
        }
    };
    const forcePullAll = async () => {
        setBusy("force");
        try {
            await api.ForcePoll();
            await api.RefreshServers();
            push({
                level: "success",
                title: "Re-pulled from server",
                body: "Pending list and servers cache refreshed.",
            });
            await load();
        }
        catch (e) {
            push({
                level: "error",
                title: "Pull failed",
                body: String(e.message ?? e),
            });
        }
        finally {
            setBusy("none");
        }
    };
    const pendingOnServer = summary?.pendingDownload ?? 0;
    const underDistributed = summary?.underDistributedSystemWide ?? 0;
    return (_jsxs(Card, { children: [_jsxs(CardHeader, { className: "flex flex-row items-center justify-between space-y-0 pb-3", children: [_jsxs("div", { children: [_jsx(CardTitle, { className: "text-base", children: "Manual sync" }), _jsx(CardDescription, { children: "Pull the latest pending list from Monitool on demand." })] }), _jsxs(Badge, { variant: "outline", className: "font-mono text-[10px]", children: ["hash: ", summary?.pendingHash ? summary.pendingHash.slice(0, 8) : "—"] })] }), _jsxs(CardContent, { className: "grid gap-4", children: [_jsxs("div", { className: "grid grid-cols-2 gap-3 md:grid-cols-4", children: [_jsx(Stat, { icon: _jsx(CloudDownload, { className: "h-4 w-4" }), label: "Pending on server", value: pendingOnServer, tone: pendingOnServer > 0 ? "warning" : "default" }), _jsx(Stat, { icon: _jsx(Server, { className: "h-4 w-4" }), label: "System under-distributed", value: underDistributed, tone: underDistributed > 0 ? "info" : "default" }), _jsx(Stat, { icon: _jsx(History, { className: "h-4 w-4" }), label: "Server says today", value: summary?.downloadedToday ?? 0 }), _jsx(Stat, { icon: _jsx(RefreshCcw, { className: "h-4 w-4" }), label: "Failed today", value: summary?.failedToday ?? 0, tone: (summary?.failedToday ?? 0) > 0 ? "warning" : "default" })] }), _jsxs("div", { className: "flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/60 bg-muted/30 p-3", children: [_jsxs("div", { className: "text-xs text-muted-foreground", children: ["Last polled", " ", _jsx("span", { className: "font-medium text-foreground", children: summary?.hasEverPolled
                                            ? formatRelative(summary.lastPolledAt)
                                            : "never" }), summary?.hasEverPolled && (_jsxs("span", { className: "ml-2 opacity-70", children: ["(", new Date(summary.lastPolledAt).toLocaleString(), ")"] }))] }), _jsxs("div", { className: "flex gap-2", children: [_jsxs(Button, { size: "sm", variant: "secondary", onClick: syncNow, disabled: busy !== "none", children: [_jsx(RefreshCcw, { className: `h-4 w-4 ${busy === "poll" ? "animate-spin" : ""}` }), "Sync now"] }), _jsxs(Button, { size: "sm", onClick: forcePullAll, disabled: busy !== "none", title: "Re-fetch pending list + server cache, ignoring local hash cache", children: [_jsx(CloudDownload, { className: `h-4 w-4 ${busy === "force" ? "animate-spin" : ""}` }), "Force pull"] })] })] })] })] }));
}
function Stat({ icon, label, value, tone = "default", }) {
    const toneCls = tone === "info"
        ? "bg-sky-500/10 text-sky-300"
        : tone === "warning"
            ? "bg-amber-500/10 text-amber-300"
            : "bg-muted/40 text-muted-foreground";
    return (_jsxs("div", { className: "rounded-lg border border-border/60 bg-card p-3", children: [_jsxs("div", { className: "flex items-center gap-2", children: [_jsx("div", { className: `grid h-7 w-7 place-items-center rounded-md ${toneCls}`, children: icon }), _jsx("div", { className: "text-xs text-muted-foreground", children: label })] }), _jsx("div", { className: "mt-1 text-xl font-semibold tabular-nums", children: value })] }));
}
