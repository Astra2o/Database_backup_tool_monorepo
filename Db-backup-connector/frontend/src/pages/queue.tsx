import { useEffect, useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { api, onEvent, type QueueItem } from "@/lib/api";
import { formatBytes, formatRelative } from "@/lib/utils";
import { useToast } from "@/components/ui/toaster";
import { X, RotateCw } from "lucide-react";

export function QueuePage() {
  const [rows, setRows] = useState<QueueItem[]>([]);
  const { push } = useToast();

  const load = async () => {
    try {
      const q = await api.GetQueue();
      setRows(Array.isArray(q) ? q : []);
    } catch {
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

  return (
    <div className="grid gap-6">
      <div>
        <h2 className="text-xl font-semibold">Queue</h2>
        <p className="text-sm text-muted-foreground">
          Every backup waiting on, downloading on, or failed on this connector.
        </p>
      </div>
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">All queue items</CardTitle>
          <CardDescription>Worker pool drains by priority then size.</CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Backup</TableHead>
                <TableHead>State</TableHead>
                <TableHead>Priority</TableHead>
                <TableHead>Size</TableHead>
                <TableHead>Attempts</TableHead>
                <TableHead>Enqueued</TableHead>
                <TableHead className="w-32"></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.length === 0 && (
                <TableRow>
                  <TableCell colSpan={7} className="text-center text-sm text-muted-foreground py-8">
                    Queue is empty.
                  </TableCell>
                </TableRow>
              )}
              {rows.map((q) => (
                <TableRow key={q.backupId}>
                  <TableCell>
                    <div className="font-medium">{q.fileName}</div>
                    <div className="text-xs text-muted-foreground">
                      {q.serverName} · {q.backupId.slice(0, 8)}…
                    </div>
                  </TableCell>
                  <TableCell>
                    <Badge variant={badgeForState(q.state)}>{q.state}</Badge>
                    {q.state === "failed" && q.lastError && (
                      <div className="mt-1 max-w-xs truncate text-xs text-red-400">{q.lastError}</div>
                    )}
                  </TableCell>
                  <TableCell className="text-xs">{q.priority}</TableCell>
                  <TableCell className="text-xs tabular-nums">{formatBytes(q.fileSize)}</TableCell>
                  <TableCell className="text-xs tabular-nums">{q.attempts}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{formatRelative(q.enqueuedAt)}</TableCell>
                  <TableCell className="text-right">
                    {q.state === "failed" && (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={async () => {
                          await api.RetryDownload(q.backupId);
                          push({ level: "info", title: "Queued for retry" });
                          load();
                        }}
                      >
                        <RotateCw className="h-4 w-4" />
                      </Button>
                    )}
                    {q.state === "downloading" && (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={async () => {
                          try {
                            await api.CancelDownload(q.backupId);
                            push({ level: "warning", title: "Cancelled" });
                            load();
                          } catch (e) {
                            push({ level: "error", title: "Cancel failed", body: String((e as Error).message ?? e) });
                          }
                        }}
                      >
                        <X className="h-4 w-4" />
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}

function badgeForState(s: QueueItem["state"]):
  | "default"
  | "outline"
  | "secondary"
  | "destructive"
  | "warning"
  | "info"
  | "success" {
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
