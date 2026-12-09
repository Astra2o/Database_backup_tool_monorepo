"use client";

import Link from "next/link";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  KeyRound,
  Copy,
  Radio,
  ArrowUp,
  ArrowDown,
  Power,
  PowerOff,
  Trash2,
  Circle,
  Download,
} from "lucide-react";
import {
  generateCollectorKeyAction,
  setPrimaryAction,
  deactivateCollectorAction,
  activateCollectorAction,
  deleteCollectorAction,
} from "@/actions/collectors";
import { toast } from "sonner";
import { format } from "date-fns";
import { useRouter } from "next/navigation";

interface Collector {
  id: number;
  collector_id: string;
  machine_name: string;
  priority: number;
  is_active: boolean;
  last_heartbeat_at: string | null;
  token_hash: string | null;
  created_at: string;
}

export function CollectorsClient({
  collectors,
  maxCollectors = 6,
  installerAvailable = false,
  installerFilename = null,
}: {
  collectors: Collector[];
  maxCollectors?: number;
  /** True when an admin has uploaded a Windows Connector installer. */
  installerAvailable?: boolean;
  /** Original filename of the live installer, for the button tooltip. */
  installerFilename?: string | null;
}) {
  const [showKeyModal, setShowKeyModal] = useState(false);
  const [generatedKey, setGeneratedKey] = useState("");
  const [loading, setLoading] = useState(false);
  const router = useRouter();

  async function generateKey() {
    setLoading(true);
    const result = await generateCollectorKeyAction();
    setLoading(false);

    if ("error" in result) {
      toast.error(result.error);
      return;
    }

    setGeneratedKey(result.activationKey!);
    setShowKeyModal(true);
    router.refresh();
  }

  async function makePrimary(id: number) {
    const result = await setPrimaryAction(id);
    if ("error" in result) {
      toast.error(result.error);
    } else {
      toast.success("Updated primary collector");
      router.refresh();
    }
  }

  async function toggleActive(id: number, currentlyActive: boolean) {
    const result = currentlyActive
      ? await deactivateCollectorAction(id)
      : await activateCollectorAction(id);

    if ("error" in result) {
      toast.error(result.error);
    } else {
      toast.success(currentlyActive ? "Collector deactivated" : "Collector activated");
      router.refresh();
    }
  }

  function isOnline(heartbeat: string | null): boolean {
    if (!heartbeat) return false;
    return Date.now() - new Date(heartbeat).getTime() < 120000;
  }

  async function handleDelete(id: number, name: string) {
    if (!confirm(`Delete collector "${name}"? This is a soft delete — the record will be hidden but kept in the database.`)) return;
    const result = await deleteCollectorAction(id);
    if ("error" in result) {
      toast.error(result.error);
    } else {
      toast.success("Collector deleted");
      router.refresh();
    }
  }

  const sorted = [...collectors].sort((a, b) => a.priority - b.priority);

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Backup Collectors</h1>
          <p className="text-muted-foreground">
            Manage collectors with priority-based failover (1 primary + up to {maxCollectors - 1} fallbacks)
          </p>
        </div>
        <div className="flex items-center gap-2">
          {/*
            Anchor with `download` (instead of a router-pushed Button)
            so the browser streams the .exe straight off the public
            `/downloads/connector` endpoint without a JS blob
            round-trip. Base UI's Button takes a `render` prop to
            swap in the underlying element, keeping the styling but
            using a real <a> so middle-click / open-in-new-tab work.

            When no installer is uploaded yet we render the same
            button as a disabled native <button> — a disabled <a> is
            still clickable, which would 404 against the download
            endpoint. The tooltip points the operator at the
            settings page where they can upload one.
          */}
          {installerAvailable ? (
            <Button
              variant="outline"
              title={
                installerFilename
                  ? `Download Windows Connector installer (${installerFilename})`
                  : "Download Windows Connector installer"
              }
              render={<a href="/downloads/connector" download rel="noreferrer" />}
            >
              <Download className="mr-2 h-4 w-4" />
              Download Connector
            </Button>
          ) : (
            <Button
              type="button"
              variant="outline"
              disabled
              title="Upload an installer in Settings → Connector Installer to enable this."
            >
              <Download className="mr-2 h-4 w-4" />
              Download Connector
            </Button>
          )}
          <Button onClick={generateKey} disabled={loading || collectors.length >= maxCollectors}>
            <KeyRound className="mr-2 h-4 w-4" /> Generate Activation Key
          </Button>
        </div>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2">
            <Radio className="h-4 w-4" /> Collectors ({collectors.length}/{maxCollectors})
          </CardTitle>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-[60px]">Priority</TableHead>
                <TableHead>Machine Name</TableHead>
                <TableHead>Collector ID</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Last Heartbeat</TableHead>
                <TableHead>Registered</TableHead>
                <TableHead className="w-[140px]">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {sorted.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={7} className="h-24 text-center">
                    No collectors configured. Generate an activation key to register the first collector.
                  </TableCell>
                </TableRow>
              ) : (
                sorted.map((collector) => (
                  <TableRow key={collector.id} className={!collector.is_active ? "opacity-50" : ""}>
                    <TableCell>
                      <Badge variant={collector.priority === 1 ? "default" : "outline"}>
                        {collector.priority === 1 ? "P1" : `F${collector.priority - 1}`}
                      </Badge>
                    </TableCell>
                    <TableCell className="font-medium">
                      <Link
                        href={`/backup/collectors/${collector.id}`}
                        className="hover:underline text-primary"
                      >
                        {collector.machine_name}
                      </Link>
                    </TableCell>
                    <TableCell>
                      <code className="text-xs bg-muted px-1.5 py-0.5 rounded">
                        {collector.collector_id.slice(0, 8)}...
                      </code>
                    </TableCell>
                    <TableCell>
                      <div className="flex items-center gap-2">
                        <Badge variant={collector.is_active ? "default" : "secondary"}>
                          {collector.is_active ? "Active" : "Inactive"}
                        </Badge>
                        {collector.token_hash ? (
                          <Badge
                            variant={isOnline(collector.last_heartbeat_at) ? "default" : "outline"}
                            className="text-xs inline-flex items-center gap-1"
                          >
                            <Circle
                              className={`h-2 w-2 fill-current ${
                                isOnline(collector.last_heartbeat_at)
                                  ? "text-emerald-500"
                                  : "text-muted-foreground"
                              }`}
                            />
                            {isOnline(collector.last_heartbeat_at) ? "Online" : "Offline"}
                          </Badge>
                        ) : (
                          <Badge variant="outline" className="text-xs">Pending</Badge>
                        )}
                      </div>
                    </TableCell>
                    <TableCell>
                      {collector.last_heartbeat_at
                        ? format(new Date(collector.last_heartbeat_at), "MMM d, HH:mm:ss")
                        : "Never"}
                    </TableCell>
                    <TableCell>
                      {format(new Date(collector.created_at), "MMM d, yyyy")}
                    </TableCell>
                    <TableCell>
                      <div className="flex items-center gap-1">
                        {collector.priority !== 1 && collector.is_active && (
                          <Button
                            variant="outline"
                            size="icon"
                            className="h-7 w-7"
                            title="Make Primary"
                            onClick={() => makePrimary(collector.id)}
                          >
                            <ArrowUp className="h-3.5 w-3.5" />
                          </Button>
                        )}
                        <Button
                          variant="outline"
                          size="icon"
                          className="h-7 w-7"
                          title={collector.is_active ? "Deactivate" : "Activate"}
                          onClick={() => toggleActive(collector.id, collector.is_active)}
                        >
                          {collector.is_active ? (
                            <PowerOff className="h-3.5 w-3.5" />
                          ) : (
                            <Power className="h-3.5 w-3.5" />
                          )}
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-7 w-7"
                          title="Delete Collector"
                          onClick={() => handleDelete(collector.id, collector.machine_name)}
                        >
                          <Trash2 className="h-3.5 w-3.5 text-destructive" />
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Dialog open={showKeyModal} onOpenChange={setShowKeyModal}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Collector Activation Key Generated</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">
              Copy this key and use it when installing the collector application on the target machine.
              This key can only be used once.
            </p>
            <div className="flex items-center gap-2">
              <Input value={generatedKey} readOnly className="font-mono" />
              <Button
                variant="outline"
                size="icon"
                onClick={() => {
                  navigator.clipboard.writeText(generatedKey);
                  toast.success("Copied to clipboard");
                }}
              >
                <Copy className="h-4 w-4" />
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
