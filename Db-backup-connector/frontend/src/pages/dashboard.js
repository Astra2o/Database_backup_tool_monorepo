import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { useEffect, useState } from "react";
import { Activity, AlertTriangle, ArrowDownToLine, Clock, HardDrive } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { api, onEvent } from "@/lib/api";
import { formatBytes } from "@/lib/utils";
import { ActiveDownloads } from "@/components/active-downloads";
import { ManualSync } from "@/components/manual-sync";
export function DashboardPage() {
    const [summary, setSummary] = useState(null);
    const [queue, setQueue] = useState([]);
    useEffect(() => {
        const load = async () => {
            try {
                setSummary(await api.GetDashboardSummary());
                const q = await api.GetQueue();
                setQueue(Array.isArray(q) ? q : []);
            }
            catch {
                /* not ready */
            }
        };
        load();
        const id = window.setInterval(load, 5000);
        const off = onEvent("queue:updated", load);
        const off2 = onEvent("download:completed", load);
        return () => {
            window.clearInterval(id);
            off();
            off2();
        };
    }, []);
    const tiles = [
        {
            title: "Pending",
            value: summary?.queuePending ?? 0,
            icon: Clock,
            hint: "Backups queued for download",
        },
        {
            title: "Active",
            value: summary?.queueDownloading ?? 0,
            icon: Activity,
            hint: "Currently downloading / verifying",
        },
        {
            title: "Today",
            value: summary?.downloadedToday ?? 0,
            icon: ArrowDownToLine,
            hint: "Backups completed today",
        },
        {
            title: "Failed today",
            value: summary?.failedToday ?? 0,
            icon: AlertTriangle,
            hint: "Errors in the last 24 h",
        },
    ];
    return (_jsxs("div", { className: "grid gap-6", children: [_jsxs("div", { children: [_jsx("h2", { className: "text-xl font-semibold", children: "Dashboard" }), _jsx("p", { className: "text-sm text-muted-foreground", children: "Live status of this connector and the work it is doing." })] }), _jsx("div", { className: "grid grid-cols-2 gap-4 lg:grid-cols-4", children: tiles.map((t) => (_jsxs(Card, { children: [_jsxs(CardHeader, { className: "flex flex-row items-center justify-between space-y-0 pb-2", children: [_jsx(CardTitle, { className: "text-sm font-medium text-muted-foreground", children: t.title }), _jsx(t.icon, { className: "h-4 w-4 text-muted-foreground" })] }), _jsxs(CardContent, { children: [_jsx("div", { className: "text-2xl font-semibold", children: t.value }), _jsx("p", { className: "text-xs text-muted-foreground", children: t.hint })] })] }, t.title))) }), _jsxs(Card, { children: [_jsxs(CardHeader, { className: "flex flex-row items-center justify-between space-y-0 pb-2", children: [_jsx(CardTitle, { className: "text-sm font-medium text-muted-foreground", children: "Stored on disk" }), _jsx(HardDrive, { className: "h-4 w-4 text-muted-foreground" })] }), _jsxs(CardContent, { children: [_jsx("div", { className: "text-2xl font-semibold", children: formatBytes(summary?.totalStoredBytes ?? 0) }), _jsx("p", { className: "text-xs text-muted-foreground", children: "Total size of backups still kept locally per current retention policy." })] })] }), _jsx(ManualSync, {}), _jsx(ActiveDownloads, { queue: queue })] }));
}
