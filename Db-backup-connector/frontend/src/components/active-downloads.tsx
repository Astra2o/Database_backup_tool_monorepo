import { useEffect, useMemo, useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { Button } from "@/components/ui/button";
import { api, onEvent, type QueueItem } from "@/lib/api";
import { formatBytes } from "@/lib/utils";
import { useToast } from "@/components/ui/toaster";

type ProgressEvent = {
  backupId: string;
  bytesDone: number;
  total: number;
};

export function ActiveDownloads({ queue }: { queue: QueueItem[] }) {
  const [progress, setProgress] = useState<Record<string, ProgressEvent>>({});
  const { push } = useToast();

  useEffect(() => {
    const off = onEvent<ProgressEvent>("download:progress", (p) => {
      setProgress((prev) => ({ ...prev, [p.backupId]: p }));
    });
    return off;
  }, []);

  // Defensive Array.isArray — bindings can briefly return null while the
  // Wails IPC layer is initialising (or if a future repo regresses to
  // returning nil slices). Component must never crash on that.
  const active = useMemo(
    () =>
      (Array.isArray(queue) ? queue : []).filter((q) =>
        ["downloading", "verifying", "confirming", "queued", "failed"].includes(q.state)
      ),
    [queue]
  );

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Active queue</CardTitle>
        <CardDescription>
          Sequential downloads sorted by priority then file size.
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-3">
        {active.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border/60 p-6 text-center text-sm text-muted-foreground">
            Queue is empty. New backups will appear here automatically.
          </div>
        ) : (
          active.map((q) => {
            const p = progress[q.backupId];
            const bytes = p?.bytesDone ?? q.bytesDone;
            const total = p?.total ?? q.fileSize;
            const pct = total > 0 ? Math.round((bytes / total) * 100) : 0;
            return (
              <div key={q.backupId} className="rounded-lg border border-border/60 p-3">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium">{q.fileName}</div>
                    <div className="truncate text-xs text-muted-foreground">
                      {q.serverName}
                      {q.projectLabel && <span> · {q.projectLabel}</span>}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <StateBadge state={q.state} />
                    <PriorityBadge priority={q.priority} />
                  </div>
                </div>
                <div className="mt-2 flex items-center gap-3">
                  <Progress value={pct} className="flex-1" />
                  <div className="w-24 text-right text-xs tabular-nums text-muted-foreground">
                    {formatBytes(bytes)} / {formatBytes(total)}
                  </div>
                  <div className="w-10 text-right text-xs font-semibold">{pct}%</div>
                </div>
                {q.state === "failed" && q.lastError && (
                  <div className="mt-2 flex items-center justify-between gap-3 text-xs text-red-400">
                    <div className="line-clamp-1">{q.lastError}</div>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={async () => {
                        try {
                          await api.RetryDownload(q.backupId);
                          push({ level: "info", title: "Retry queued" });
                        } catch (e) {
                          push({
                            level: "error",
                            title: "Retry failed",
                            body: String((e as Error).message ?? e),
                          });
                        }
                      }}
                    >
                      Retry
                    </Button>
                  </div>
                )}
              </div>
            );
          })
        )}
      </CardContent>
    </Card>
  );
}

function StateBadge({ state }: { state: QueueItem["state"] }) {
  switch (state) {
    case "downloading":
      return <Badge variant="info">Downloading</Badge>;
    case "verifying":
      return <Badge variant="secondary">Verifying</Badge>;
    case "confirming":
      return <Badge variant="secondary">Confirming</Badge>;
    case "queued":
      return <Badge variant="outline">Queued</Badge>;
    case "failed":
      return <Badge variant="destructive">Failed</Badge>;
    case "revoked":
      return <Badge variant="warning">Revoked</Badge>;
    case "completed":
      return <Badge variant="success">Done</Badge>;
  }
}

function PriorityBadge({ priority }: { priority: QueueItem["priority"] }) {
  if (priority === "high") return <Badge variant="warning">High</Badge>;
  if (priority === "low") return <Badge variant="outline">Low</Badge>;
  return null;
}
