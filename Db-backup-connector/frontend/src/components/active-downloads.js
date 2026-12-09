import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { useEffect, useMemo, useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { Button } from "@/components/ui/button";
import { api, onEvent } from "@/lib/api";
import { formatBytes } from "@/lib/utils";
import { useToast } from "@/components/ui/toaster";
export function ActiveDownloads({ queue }) {
    const [progress, setProgress] = useState({});
    const { push } = useToast();
    useEffect(() => {
        const off = onEvent("download:progress", (p) => {
            setProgress((prev) => ({ ...prev, [p.backupId]: p }));
        });
        return off;
    }, []);
    // Defensive Array.isArray — bindings can briefly return null while the
    // Wails IPC layer is initialising (or if a future repo regresses to
    // returning nil slices). Component must never crash on that.
    const active = useMemo(() => (Array.isArray(queue) ? queue : []).filter((q) => ["downloading", "verifying", "confirming", "queued", "failed"].includes(q.state)), [queue]);
    return (_jsxs(Card, { children: [_jsxs(CardHeader, { children: [_jsx(CardTitle, { className: "text-base", children: "Active queue" }), _jsx(CardDescription, { children: "Sequential downloads sorted by priority then file size." })] }), _jsx(CardContent, { className: "grid gap-3", children: active.length === 0 ? (_jsx("div", { className: "rounded-lg border border-dashed border-border/60 p-6 text-center text-sm text-muted-foreground", children: "Queue is empty. New backups will appear here automatically." })) : (active.map((q) => {
                    const p = progress[q.backupId];
                    const bytes = p?.bytesDone ?? q.bytesDone;
                    const total = p?.total ?? q.fileSize;
                    const pct = total > 0 ? Math.round((bytes / total) * 100) : 0;
                    return (_jsxs("div", { className: "rounded-lg border border-border/60 p-3", children: [_jsxs("div", { className: "flex items-center justify-between gap-3", children: [_jsxs("div", { className: "min-w-0", children: [_jsx("div", { className: "truncate text-sm font-medium", children: q.fileName }), _jsxs("div", { className: "truncate text-xs text-muted-foreground", children: [q.serverName, q.projectLabel && _jsxs("span", { children: [" \u00B7 ", q.projectLabel] })] })] }), _jsxs("div", { className: "flex items-center gap-2", children: [_jsx(StateBadge, { state: q.state }), _jsx(PriorityBadge, { priority: q.priority })] })] }), _jsxs("div", { className: "mt-2 flex items-center gap-3", children: [_jsx(Progress, { value: pct, className: "flex-1" }), _jsxs("div", { className: "w-24 text-right text-xs tabular-nums text-muted-foreground", children: [formatBytes(bytes), " / ", formatBytes(total)] }), _jsxs("div", { className: "w-10 text-right text-xs font-semibold", children: [pct, "%"] })] }), q.state === "failed" && q.lastError && (_jsxs("div", { className: "mt-2 flex items-center justify-between gap-3 text-xs text-red-400", children: [_jsx("div", { className: "line-clamp-1", children: q.lastError }), _jsx(Button, { variant: "ghost", size: "sm", onClick: async () => {
                                            try {
                                                await api.RetryDownload(q.backupId);
                                                push({ level: "info", title: "Retry queued" });
                                            }
                                            catch (e) {
                                                push({
                                                    level: "error",
                                                    title: "Retry failed",
                                                    body: String(e.message ?? e),
                                                });
                                            }
                                        }, children: "Retry" })] }))] }, q.backupId));
                })) })] }));
}
function StateBadge({ state }) {
    switch (state) {
        case "downloading":
            return _jsx(Badge, { variant: "info", children: "Downloading" });
        case "verifying":
            return _jsx(Badge, { variant: "secondary", children: "Verifying" });
        case "confirming":
            return _jsx(Badge, { variant: "secondary", children: "Confirming" });
        case "queued":
            return _jsx(Badge, { variant: "outline", children: "Queued" });
        case "failed":
            return _jsx(Badge, { variant: "destructive", children: "Failed" });
        case "revoked":
            return _jsx(Badge, { variant: "warning", children: "Revoked" });
        case "completed":
            return _jsx(Badge, { variant: "success", children: "Done" });
    }
}
function PriorityBadge({ priority }) {
    if (priority === "high")
        return _jsx(Badge, { variant: "warning", children: "High" });
    if (priority === "low")
        return _jsx(Badge, { variant: "outline", children: "Low" });
    return null;
}
