import { RefreshCcw, FolderOpen } from "lucide-react";
import { Button } from "@/components/ui/button";
import { api, type ConnectionMode } from "@/lib/api";
import { useConnection } from "@/hooks/use-connection";
import { useToast } from "@/components/ui/toaster";

const MODE_LABELS: Record<ConnectionMode, { label: string; cls: string; dot: string }> = {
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
  const mode = (status?.mode ?? "offline") as ConnectionMode;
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
    } catch (e: unknown) {
      push({
        level: "error",
        title: "Sync failed",
        body: String((e as Error).message ?? e),
      });
    }
  };

  const openFolder = async () => {
    try {
      await api.OpenDownloadFolder();
    } catch (e: unknown) {
      push({
        level: "error",
        title: "Could not open folder",
        body: String((e as Error).message ?? e),
      });
    }
  };

  return (
    <header className="flex h-14 items-center justify-between border-b border-border/60 bg-card/40 px-6">
      <div className="flex min-w-0 items-center gap-3">
        <div
          title={tooltip}
          className={`inline-flex items-center gap-2 rounded-full px-3 py-1 text-xs font-medium ${meta.cls}`}
        >
          <span className={`inline-block h-2 w-2 rounded-full ${meta.dot}`} />
          <span>{meta.label}</span>
          {status?.lastErrorCode && mode === "offline" && (
            <code className="rounded bg-background/40 px-1 py-px font-mono text-[10px] tracking-tight">
              {status.lastErrorCode}
            </code>
          )}
        </div>
        {status?.lastErrorTitle && mode !== "dual" && mode !== "sse" && (
          <div
            className="hidden truncate text-xs text-muted-foreground md:block"
            title={tooltip}
          >
            {status.lastErrorTitle}
          </div>
        )}
      </div>
      <div className="flex items-center gap-2">
        <Button size="sm" variant="ghost" onClick={openFolder}>
          <FolderOpen className="h-4 w-4" />
          Open folder
        </Button>
        <Button size="sm" variant="secondary" onClick={refreshAll}>
          <RefreshCcw className="h-4 w-4" />
          Sync now
        </Button>
      </div>
    </header>
  );
}
