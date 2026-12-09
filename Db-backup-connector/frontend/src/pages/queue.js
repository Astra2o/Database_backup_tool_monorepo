import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { useEffect, useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow, } from "@/components/ui/table";
import { api, onEvent } from "@/lib/api";
import { formatBytes, formatRelative } from "@/lib/utils";
import { useToast } from "@/components/ui/toaster";
import { X, RotateCw } from "lucide-react";
export function QueuePage() {
    const [rows, setRows] = useState([]);
    const { push } = useToast();
    const load = async () => {
        try {
            const q = await api.GetQueue();
            setRows(Array.isArray(q) ? q : []);
        }
        catch {
            /* not ready */
        }
    };
    useEffect(() => {
        load();
        const id = window.setInterval(load, 4000);
        const off = onEvent("queue:updated", load);
        const off2 = onEvent("download:completed", load);
        return () => {
            window.clearInterval(id);
            off();
            off2();
        };
    }, []);
    return (_jsxs("div", { className: "grid gap-6", children: [_jsxs("div", { children: [_jsx("h2", { className: "text-xl font-semibold", children: "Queue" }), _jsx("p", { className: "text-sm text-muted-foreground", children: "Every backup waiting on, downloading on, or failed on this connector." })] }), _jsxs(Card, { children: [_jsxs(CardHeader, { className: "pb-2", children: [_jsx(CardTitle, { className: "text-base", children: "All queue items" }), _jsx(CardDescription, { children: "Worker pool drains by priority then size." })] }), _jsx(CardContent, { className: "p-0", children: _jsxs(Table, { children: [_jsx(TableHeader, { children: _jsxs(TableRow, { children: [_jsx(TableHead, { children: "Backup" }), _jsx(TableHead, { children: "State" }), _jsx(TableHead, { children: "Priority" }), _jsx(TableHead, { children: "Size" }), _jsx(TableHead, { children: "Attempts" }), _jsx(TableHead, { children: "Enqueued" }), _jsx(TableHead, { className: "w-32" })] }) }), _jsxs(TableBody, { children: [rows.length === 0 && (_jsx(TableRow, { children: _jsx(TableCell, { colSpan: 7, className: "text-center text-sm text-muted-foreground py-8", children: "Queue is empty." }) })), rows.map((q) => (_jsxs(TableRow, { children: [_jsxs(TableCell, { children: [_jsx("div", { className: "font-medium", children: q.fileName }), _jsxs("div", { className: "text-xs text-muted-foreground", children: [q.serverName, " \u00B7 ", q.backupId.slice(0, 8), "\u2026"] })] }), _jsxs(TableCell, { children: [_jsx(Badge, { variant: badgeForState(q.state), children: q.state }), q.state === "failed" && q.lastError && (_jsx("div", { className: "mt-1 max-w-xs truncate text-xs text-red-400", children: q.lastError }))] }), _jsx(TableCell, { className: "text-xs", children: q.priority }), _jsx(TableCell, { className: "text-xs tabular-nums", children: formatBytes(q.fileSize) }), _jsx(TableCell, { className: "text-xs tabular-nums", children: q.attempts }), _jsx(TableCell, { className: "text-xs text-muted-foreground", children: formatRelative(q.enqueuedAt) }), _jsxs(TableCell, { className: "text-right", children: [q.state === "failed" && (_jsx(Button, { size: "sm", variant: "ghost", onClick: async () => {
                                                                await api.RetryDownload(q.backupId);
                                                                push({ level: "info", title: "Queued for retry" });
                                                                load();
                                                            }, children: _jsx(RotateCw, { className: "h-4 w-4" }) })), q.state === "downloading" && (_jsx(Button, { size: "sm", variant: "ghost", onClick: async () => {
                                                                try {
                                                                    await api.CancelDownload(q.backupId);
                                                                    push({ level: "warning", title: "Cancelled" });
                                                                    load();
                                                                }
                                                                catch (e) {
                                                                    push({ level: "error", title: "Cancel failed", body: String(e.message ?? e) });
                                                                }
                                                            }, children: _jsx(X, { className: "h-4 w-4" }) }))] })] }, q.backupId)))] })] }) })] })] }));
}
function badgeForState(s) {
    switch (s) {
        case "queued":
            return "outline";
        case "downloading":
            return "info";
        case "verifying":
        case "confirming":
            return "secondary";
        case "completed":
            return "success";
        case "failed":
            return "destructive";
        case "revoked":
            return "warning";
    }
}
