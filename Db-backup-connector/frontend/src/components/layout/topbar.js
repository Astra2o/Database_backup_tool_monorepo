import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { RefreshCcw, FolderOpen } from "lucide-react";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { useConnection } from "@/hooks/use-connection";
import { useToast } from "@/components/ui/toaster";
const MODE_LABELS = {
    dual: {
        label: "Live (SSE + Polling)",
        cls: "bg-emerald-500/15 text-emerald-300",
        dot: "bg-emerald-400 animate-pulse",
    },
    sse: {
        label: "Live (SSE only)",
        cls: "bg-emerald-500/15 text-emerald-300",
        dot: "bg-emerald-400 animate-pulse",
    },
    polling: {
        label: "Polling only",
        cls: "bg-amber-500/15 text-amber-300",
        dot: "bg-amber-400 animate-pulse",
    },
    offline: {
        label: "Monitor tool not connected",
        cls: "bg-red-500/15 text-red-300",
        dot: "bg-red-400",
    },
};
export function Topbar() {
    const { status, refresh } = useConnection();
    const { push } = useToast();
    const mode = (status?.mode ?? "offline");
    const meta = MODE_LABELS[mode];
    const tooltip = status?.lastError
        ? `${status.lastErrorTitle || "Connection error"}${status.lastErrorCode ? " (" + status.lastErrorCode + ")" : ""}\n${status.lastErrorHint || status.lastError}`
        : undefined;
    const refreshAll = async () => {
        try {
            await api.ForcePoll();
            await api.RefreshServers();
            await refresh();
            push({ level: "info", title: "Sync complete" });
        }
        catch (e) {
            push({
                level: "error",
                title: "Sync failed",
                body: String(e.message ?? e),
            });
        }
    };
    const openFolder = async () => {
        try {
            await api.OpenDownloadFolder();
        }
        catch (e) {
            push({
                level: "error",
                title: "Could not open folder",
                body: String(e.message ?? e),
            });
        }
    };
    return (_jsxs("header", { className: "flex h-14 items-center justify-between border-b border-border/60 bg-card/40 px-6", children: [_jsxs("div", { className: "flex min-w-0 items-center gap-3", children: [_jsxs("div", { title: tooltip, className: `inline-flex items-center gap-2 rounded-full px-3 py-1 text-xs font-medium ${meta.cls}`, children: [_jsx("span", { className: `inline-block h-2 w-2 rounded-full ${meta.dot}` }), _jsx("span", { children: meta.label }), status?.lastErrorCode && mode === "offline" && (_jsx("code", { className: "rounded bg-background/40 px-1 py-px font-mono text-[10px] tracking-tight", children: status.lastErrorCode }))] }), status?.lastErrorTitle && mode !== "dual" && mode !== "sse" && (_jsx("div", { className: "hidden truncate text-xs text-muted-foreground md:block", title: tooltip, children: status.lastErrorTitle }))] }), _jsxs("div", { className: "flex items-center gap-2", children: [_jsxs(Button, { size: "sm", variant: "ghost", onClick: openFolder, children: [_jsx(FolderOpen, { className: "h-4 w-4" }), "Open folder"] }), _jsxs(Button, { size: "sm", variant: "secondary", onClick: refreshAll, children: [_jsx(RefreshCcw, { className: "h-4 w-4" }), "Sync now"] })] })] }));
}
