"use client";

import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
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
import { Trash2, RefreshCw, Search, AlertTriangle } from "lucide-react";
import { deleteBackupAction, reDispatchAction } from "@/actions/backups";
import { toast } from "sonner";
import { format } from "date-fns";
import { useRouter } from "next/navigation";

interface Backup {
  id: number;
  backup_id: string;
  server_name: string;
  project_label: string | null;
  file_name: string;
  file_size: number;
  status: string;
  partial_reason: string | null;
  collector_machine_name: string | null;
  downloaded_at: string | null;
  created_at: string;
  download_count?: number;
  required_download_count?: number;
  connectorDownloads?: {
    collector_id: number;
    collector_machine_name: string;
    downloaded_at: string | null;
  }[];
}

const statusColors: Record<string, string> = {
  available: "outline",
  assigned: "secondary",
  downloading: "default",
  downloaded: "default",
  distributing: "secondary",
  fully_distributed: "default",
  expired: "secondary",
  failed: "destructive",
  partial: "outline",
};

function formatSize(bytes: number): string {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${units[i]}`;
}

function fmtConnectorDownload(value: string | null | undefined): string {
  if (!value) return "—";
  return format(new Date(value), "dd MMM yyyy, HH:mm");
}

export function BackupsClient({ backups }: { backups: Backup[] }) {
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [search, setSearch] = useState("");
  const router = useRouter();

  const filtered = backups.filter((b) => {
    if (statusFilter !== "all" && b.status !== statusFilter) return false;
    if (search) {
      const term = search.toLowerCase();
      return (
        b.server_name?.toLowerCase().includes(term) ||
        b.project_label?.toLowerCase().includes(term) ||
        b.backup_id.toLowerCase().includes(term)
      );
    }
    return true;
  });

  async function handleDelete(id: number, backupUuid: string) {
    if (!confirm("Delete this backup permanently?")) return;
    const result = await deleteBackupAction(id, backupUuid);
    if ("error" in result) {
      toast.error(result.error);
    } else {
      toast.success("Backup deleted");
      router.refresh();
    }
  }

  async function handleReDispatch(id: number) {
    const result = await reDispatchAction(id);
    if ("error" in result) {
      toast.error(result.error);
    } else {
      toast.success("Backup re-dispatched");
      router.refresh();
    }
  }

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Backups</h1>
        <p className="text-muted-foreground">
          View and manage completed backup files
        </p>
      </div>

      <div className="flex items-center gap-3">
        <div className="relative max-w-xs flex-1">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            placeholder="Search backups..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="pl-9"
          />
        </div>
        <Select value={statusFilter} onValueChange={(v) => v && setStatusFilter(v)}>
          <SelectTrigger className="w-[160px]">
            <SelectValue placeholder="Filter by status" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All Statuses</SelectItem>
            <SelectItem value="available">Available</SelectItem>
            <SelectItem value="distributing">Distributing</SelectItem>
            <SelectItem value="fully_distributed">Fully Distributed</SelectItem>
            <SelectItem value="assigned">Assigned (legacy)</SelectItem>
            <SelectItem value="downloading">Downloading (legacy)</SelectItem>
            <SelectItem value="downloaded">Downloaded (legacy)</SelectItem>
            <SelectItem value="partial">Partial</SelectItem>
            <SelectItem value="expired">Expired</SelectItem>
            <SelectItem value="failed">Failed</SelectItem>
          </SelectContent>
        </Select>
        <span className="text-sm text-muted-foreground">
          {filtered.length} backup(s)
        </span>
      </div>

      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Server</TableHead>
              <TableHead>File</TableHead>
              <TableHead>Size</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="w-[110px]">Distribution</TableHead>
              <TableHead>Connectors</TableHead>
              <TableHead>Created</TableHead>
              <TableHead className="w-[100px]">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {filtered.length === 0 ? (
              <TableRow>
                <TableCell colSpan={8} className="h-24 text-center">
                  No backups found.
                </TableCell>
              </TableRow>
            ) : (
              filtered.map((backup) => {
                const copies = backup.download_count ?? 0;
                const required = backup.required_download_count ?? 2;
                const meetsThreshold = copies >= required;
                return (
                <TableRow key={backup.id}>
                  <TableCell>
                    <div>
                      <span className="font-medium">{backup.server_name}</span>
                      {backup.project_label && (
                        <Badge variant="outline" className="ml-2 text-xs">
                          {backup.project_label}
                        </Badge>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="text-sm">{backup.file_name}</TableCell>
                  <TableCell>{formatSize(backup.file_size)}</TableCell>
                  <TableCell>
                    <Badge variant={statusColors[backup.status] as "default" | "destructive" | "outline" | "secondary"}>
                      {backup.status === "fully_distributed" ? "distributed" : backup.status}
                    </Badge>
                    {backup.partial_reason && (
                      <span
                        className="inline-flex items-center text-orange-500 ml-1 cursor-help align-middle"
                        title={backup.partial_reason}
                      >
                        <AlertTriangle className="h-3.5 w-3.5" />
                      </span>
                    )}
                  </TableCell>
                  <TableCell>
                    <Badge
                      variant={meetsThreshold ? "default" : copies > 0 ? "secondary" : "outline"}
                      title={`${copies} of ${required} connector copies confirmed`}
                    >
                      {copies} / {required}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    {backup.connectorDownloads &&
                    backup.connectorDownloads.length > 0 ? (
                      <ul className="space-y-1 text-xs">
                        {backup.connectorDownloads.map((dl) => (
                          <li key={dl.collector_id}>
                            <span className="font-medium">
                              {dl.collector_machine_name}
                            </span>
                            <span className="text-muted-foreground">
                              {" "}
                              · {fmtConnectorDownload(dl.downloaded_at)}
                            </span>
                          </li>
                        ))}
                      </ul>
                    ) : backup.collector_machine_name ? (
                      <span className="text-xs">
                        {backup.collector_machine_name}
                        {backup.downloaded_at && (
                          <span className="text-muted-foreground">
                            {" "}
                            · {fmtConnectorDownload(backup.downloaded_at)}
                          </span>
                        )}
                      </span>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </TableCell>
                  <TableCell>
                    {format(new Date(backup.created_at), "MMM d, HH:mm")}
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center gap-1">
                      {["assigned", "failed"].includes(backup.status) && (
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-7 w-7"
                          onClick={() => handleReDispatch(backup.id)}
                          title="Re-dispatch"
                        >
                          <RefreshCw className="h-3.5 w-3.5" />
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7"
                        onClick={() => handleDelete(backup.id, backup.backup_id)}
                        title="Delete"
                      >
                        <Trash2 className="h-3.5 w-3.5 text-destructive" />
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}
