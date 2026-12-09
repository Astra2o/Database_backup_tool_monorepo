"use client";

import { Fragment, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  ArrowLeft,
  Circle,
  HardDrive,
  Loader2,
  Server,
  ChevronDown,
  ChevronRight,
} from "lucide-react";
import { format } from "date-fns";
import { toast } from "sonner";
import { updateCollectorRetentionAction } from "@/actions/collectors";

interface CollectorInfo {
  id: number;
  collector_id: string;
  machine_name: string;
  priority: number;
  is_active: boolean;
  last_heartbeat_at: string | null;
  inventory_reported_at: string | null;
  retention_daily_days: number;
  retention_weekly_sundays: number;
  retention_yearly_slots: number;
  created_at: string;
}

interface InventoryItem {
  backup_id: number;
  backup_uuid: string;
  server_id: number;
  server_name: string;
  project_label: string | null;
  file_name: string;
  file_size: number;
  backup_status: string;
  backup_created_at: string;
  reported_at: string;
  file_size_bytes: number | null;
  retention_tier: "daily" | "weekly" | "yearly" | null;
  downloaded_at: string | null;
}

interface ServerRow {
  id: number;
  server_name: string;
  project_label: string | null;
  retention_days: number | null;
  agent_id: number | null;
  agent_hostname?: string;
}

function formatSize(bytes: number): string {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(
    units.length - 1,
    Math.floor(Math.log(bytes) / Math.log(1024))
  );
  return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${units[i]}`;
}

function fmtDownloadDate(value: string | null | undefined): string {
  if (!value) return "—";
  return format(new Date(value), "dd MMM yyyy, HH:mm");
}

function fmtBackupDate(value: string): string {
  return format(new Date(value), "dd MMM yyyy");
}

function isOnline(heartbeat: string | null): boolean {
  if (!heartbeat) return false;
  return Date.now() - new Date(heartbeat).getTime() < 120_000;
}

export function CollectorDetailClient({
  collector,
  inventory,
  servers,
  storedCount,
}: {
  collector: CollectorInfo;
  inventory: InventoryItem[];
  servers: ServerRow[];
  storedCount: number;
}) {
  const router = useRouter();
  const [savingRetention, setSavingRetention] = useState(false);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [filters, setFilters] = useState<
    Record<number, "all" | "daily" | "weekly" | "yearly">
  >({});
  const online = isOnline(collector.last_heartbeat_at);

  const inventoryByServer = new Map<number, InventoryItem[]>();
  for (const item of inventory) {
    const list = inventoryByServer.get(item.server_id) ?? [];
    list.push(item);
    inventoryByServer.set(item.server_id, list);
  }

  function toggleServer(serverId: number) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(serverId)) {
        next.delete(serverId);
      } else {
        next.add(serverId);
      }
      return next;
    });
  }

  function setServerFilter(
    serverId: number,
    tier: "all" | "daily" | "weekly" | "yearly"
  ) {
    setFilters((prev) => ({ ...prev, [serverId]: tier }));
  }

  function tierCounts(items: InventoryItem[]) {
    return {
      all: items.length,
      daily: items.filter((i) => i.retention_tier === "daily").length,
      weekly: items.filter((i) => i.retention_tier === "weekly").length,
      yearly: items.filter((i) => i.retention_tier === "yearly").length,
    };
  }

  async function handleRetentionSave(formData: FormData) {
    setSavingRetention(true);
    const result = await updateCollectorRetentionAction(collector.id, formData);
    setSavingRetention(false);
    if ("error" in result) {
      toast.error(result.error);
    } else {
      toast.success("Retention policy updated");
      router.refresh();
    }
  }

  return (
    <div className="space-y-6 p-6">
      <div className="flex items-start gap-4">
        <Button variant="ghost" size="icon" render={<Link href="/backup/collectors" />}>
          <ArrowLeft className="h-4 w-4" />
        </Button>
        <div className="flex-1 space-y-1">
          <div className="flex items-center gap-3 flex-wrap">
            <h1 className="text-2xl font-semibold">{collector.machine_name}</h1>
            <Badge variant={online ? "default" : "secondary"}>
              <Circle
                className={`h-2 w-2 mr-1 ${online ? "fill-emerald-500 text-emerald-500" : "fill-muted-foreground"}`}
              />
              {online ? "Online" : "Offline"}
            </Badge>
            {collector.priority === 1 && (
              <Badge variant="outline">Primary</Badge>
            )}
            {!collector.is_active && (
              <Badge variant="destructive">Deactivated</Badge>
            )}
          </div>
          <p className="text-sm text-muted-foreground font-mono">
            {collector.collector_id}
          </p>
          <div className="flex flex-wrap gap-4 text-xs text-muted-foreground pt-1">
            <span>
              Last heartbeat:{" "}
              {collector.last_heartbeat_at
                ? fmtDownloadDate(collector.last_heartbeat_at)
                : "Never"}
            </span>
            <span>
              Last inventory sync:{" "}
              {collector.inventory_reported_at
                ? fmtDownloadDate(collector.inventory_reported_at)
                : "Not synced yet"}
            </span>
            <span>{storedCount} stored backup(s)</span>
          </div>
        </div>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Retention Policy</CardTitle>
        </CardHeader>
        <CardContent>
          <form action={handleRetentionSave} className="space-y-4">
            <div className="grid gap-4 md:grid-cols-3">
              <div className="space-y-2">
                <Label htmlFor="retention_daily_days">Daily — last N days</Label>
                <Input
                  id="retention_daily_days"
                  name="retention_daily_days"
                  type="number"
                  min={1}
                  max={30}
                  defaultValue={collector.retention_daily_days ?? 7}
                />
                <p className="text-xs text-muted-foreground">
                  Keep every backup from the last N days (max 30).
                </p>
              </div>
              <div className="space-y-2">
                <Label>Weekly — Sunday snapshots</Label>
                <Select
                  name="retention_weekly_sundays"
                  defaultValue={String(collector.retention_weekly_sundays ?? 4)}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="4">4 Sundays</SelectItem>
                    <SelectItem value="8">8 Sundays</SelectItem>
                    <SelectItem value="12">12 Sundays</SelectItem>
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">
                  Beyond daily window; fallback Sat → Mon if no Sunday backup.
                </p>
              </div>
              <div className="space-y-2">
                <Label>Yearly — monthly anchors</Label>
                <Select
                  name="retention_yearly_slots"
                  defaultValue={String(collector.retention_yearly_slots ?? 12)}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="12">12 — month-end only</SelectItem>
                    <SelectItem value="24">24 — 15th + month-end</SelectItem>
                    <SelectItem value="36">36 — 10th + 20th + month-end</SelectItem>
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">
                  Anchor snapshots across the last 12 months.
                </p>
              </div>
            </div>
            <Button type="submit" disabled={savingRetention}>
              {savingRetention && (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              )}
              Save retention policy
            </Button>
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2">
            <Server className="h-4 w-4" />
            Servers &amp; Backups
            <span className="text-sm font-normal text-muted-foreground">
              ({storedCount} stored)
            </span>
          </CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-8" />
                <TableHead>Server</TableHead>
                <TableHead>Daily override</TableHead>
                <TableHead>Backups</TableHead>
                <TableHead>Agent</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {servers.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={5} className="text-center text-muted-foreground">
                    No active servers.
                  </TableCell>
                </TableRow>
              ) : (
                servers.map((s) => {
                  const items = inventoryByServer.get(s.id) ?? [];
                  const counts = tierCounts(items);
                  const isOpen = expanded.has(s.id);
                  const activeFilter = filters[s.id] ?? "all";
                  const filteredItems =
                    activeFilter === "all"
                      ? items
                      : items.filter((i) => i.retention_tier === activeFilter);

                  return (
                    <Fragment key={s.id}>
                      <TableRow
                        className="cursor-pointer"
                        onClick={() => toggleServer(s.id)}
                      >
                        <TableCell>
                          {isOpen ? (
                            <ChevronDown className="h-4 w-4 text-muted-foreground" />
                          ) : (
                            <ChevronRight className="h-4 w-4 text-muted-foreground" />
                          )}
                        </TableCell>
                        <TableCell>
                          <div className="font-medium">{s.server_name}</div>
                          {s.project_label && (
                            <span className="text-xs text-muted-foreground">
                              {s.project_label}
                            </span>
                          )}
                        </TableCell>
                        <TableCell>
                          {s.retention_days != null ? (
                            <Badge variant="outline">{s.retention_days} days</Badge>
                          ) : (
                            <span className="text-muted-foreground text-sm">
                              Connector default
                            </span>
                          )}
                        </TableCell>
                        <TableCell>
                          <Badge variant="secondary">{counts.all}</Badge>
                        </TableCell>
                        <TableCell>
                          {s.agent_id ? (
                            <Link
                              href={`/backup/agents/${s.agent_id}`}
                              className="text-sm text-primary hover:underline"
                              onClick={(e) => e.stopPropagation()}
                            >
                              {s.agent_hostname ?? `Agent #${s.agent_id}`}
                            </Link>
                          ) : (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </TableCell>
                      </TableRow>
                      {isOpen && (
                        <TableRow className="hover:bg-transparent">
                          <TableCell colSpan={5} className="bg-muted/30 p-4">
                            {items.length === 0 ? (
                              <p className="text-sm text-muted-foreground py-2">
                                No backups reported for this server yet.
                              </p>
                            ) : (
                              <div className="space-y-3">
                                <div className="flex flex-wrap gap-2">
                                  {(
                                    [
                                      { key: "all", label: "All" },
                                      { key: "daily", label: "Daily" },
                                      { key: "weekly", label: "Weekly" },
                                      { key: "yearly", label: "Yearly" },
                                    ] as const
                                  ).map((tab) => (
                                    <Button
                                      key={tab.key}
                                      type="button"
                                      size="sm"
                                      variant={
                                        activeFilter === tab.key
                                          ? "default"
                                          : "outline"
                                      }
                                      onClick={() =>
                                        setServerFilter(s.id, tab.key)
                                      }
                                    >
                                      {tab.label} ({counts[tab.key]})
                                    </Button>
                                  ))}
                                </div>
                                {filteredItems.length === 0 ? (
                                  <p className="text-sm text-muted-foreground py-2">
                                    No {activeFilter} backups.
                                  </p>
                                ) : (
                                  <div className="rounded-md border bg-background">
                                    <Table>
                                      <TableHeader>
                                        <TableRow>
                                          <TableHead>Backup date</TableHead>
                                          <TableHead>File</TableHead>
                                          <TableHead>Size</TableHead>
                                          <TableHead>Tier</TableHead>
                                          <TableHead>Downloaded</TableHead>
                                          <TableHead>Last reported</TableHead>
                                        </TableRow>
                                      </TableHeader>
                                      <TableBody>
                                        {filteredItems.map((item) => (
                                          <TableRow key={`${item.backup_id}`}>
                                            <TableCell>
                                              <div>
                                                {fmtBackupDate(
                                                  item.backup_created_at
                                                )}
                                              </div>
                                              <div className="text-xs text-muted-foreground">
                                                {format(
                                                  new Date(
                                                    item.backup_created_at
                                                  ),
                                                  "HH:mm"
                                                )}
                                              </div>
                                            </TableCell>
                                            <TableCell className="text-sm max-w-[200px] truncate">
                                              {item.file_name}
                                            </TableCell>
                                            <TableCell>
                                              <span className="inline-flex items-center gap-1 text-sm">
                                                <HardDrive className="h-3 w-3 text-muted-foreground" />
                                                {formatSize(
                                                  item.file_size_bytes ??
                                                    item.file_size
                                                )}
                                              </span>
                                            </TableCell>
                                            <TableCell>
                                              {item.retention_tier ? (
                                                <Badge
                                                  variant="outline"
                                                  className="capitalize"
                                                >
                                                  {item.retention_tier}
                                                </Badge>
                                              ) : (
                                                <span className="text-muted-foreground">
                                                  —
                                                </span>
                                              )}
                                            </TableCell>
                                            <TableCell className="text-sm">
                                              {fmtDownloadDate(
                                                item.downloaded_at
                                              )}
                                            </TableCell>
                                            <TableCell className="text-sm text-muted-foreground">
                                              {fmtDownloadDate(
                                                item.reported_at
                                              )}
                                            </TableCell>
                                          </TableRow>
                                        ))}
                                      </TableBody>
                                    </Table>
                                  </div>
                                )}
                              </div>
                            )}
                          </TableCell>
                        </TableRow>
                      )}
                    </Fragment>
                  );
                })
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
