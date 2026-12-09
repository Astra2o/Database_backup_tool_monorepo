import { useEffect, useState } from "react";
import { Activity, AlertTriangle, ArrowDownToLine, Clock, HardDrive } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { api, type DashboardSummary, type QueueItem, onEvent } from "@/lib/api";
import { formatBytes } from "@/lib/utils";
import { ActiveDownloads } from "@/components/active-downloads";
import { ManualSync } from "@/components/manual-sync";

export function DashboardPage() {
  const [summary, setSummary] = useState<DashboardSummary | null>(null);
  const [queue, setQueue] = useState<QueueItem[]>([]);

  useEffect(() => {
    const load = async () => {
      try {
        setSummary(await api.GetDashboardSummary());
        const q = await api.GetQueue();
        setQueue(Array.isArray(q) ? q : []);
      } catch {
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

  return (
    <div className="grid gap-6">
      <div>
        <h2 className="text-xl font-semibold">Dashboard</h2>
        <p className="text-sm text-muted-foreground">
          Live status of this connector and the work it is doing.
        </p>
      </div>

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        {tiles.map((t) => (
          <Card key={t.title}>
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
              <CardTitle className="text-sm font-medium text-muted-foreground">{t.title}</CardTitle>
              <t.icon className="h-4 w-4 text-muted-foreground" />
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-semibold">{t.value}</div>
              <p className="text-xs text-muted-foreground">{t.hint}</p>
            </CardContent>
          </Card>
        ))}
      </div>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
          <CardTitle className="text-sm font-medium text-muted-foreground">Stored on disk</CardTitle>
          <HardDrive className="h-4 w-4 text-muted-foreground" />
        </CardHeader>
        <CardContent>
          <div className="text-2xl font-semibold">{formatBytes(summary?.totalStoredBytes ?? 0)}</div>
          <p className="text-xs text-muted-foreground">
            Total size of backups still kept locally per current retention policy.
          </p>
        </CardContent>
      </Card>

      <ManualSync />

      <ActiveDownloads queue={queue} />
    </div>
  );
}
