"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { toast } from "sonner";
import {
  Upload,
  CheckCircle2,
  AlertTriangle,
  FileDown,
  Loader2,
  Copy,
  ExternalLink,
  MonitorDown,
} from "lucide-react";

interface ConnectorInstallerManifest {
  uploaded_at: string;
  uploaded_by_user_id: string | null;
  uploaded_by_name: string | null;
  original_filename: string | null;
  size_bytes: number;
  sha256: string;
}

interface ConnectorInstallerStatus {
  installed: boolean;
  manifest: ConnectorInstallerManifest | null;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

function shortHash(h: string): string {
  return h.length > 16 ? `${h.slice(0, 8)}…${h.slice(-8)}` : h;
}

const subscribeNoop = () => () => {};
const getOriginSnapshot = () => window.location.origin;
const getOriginServerSnapshot = () => "";

export function ConnectorInstallerTab() {
  const [status, setStatus] = useState<ConnectorInstallerStatus | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [selected, setSelected] = useState<File | null>(null);
  const origin = useSyncExternalStore(
    subscribeNoop,
    getOriginSnapshot,
    getOriginServerSnapshot
  );
  const fileInputRef = useRef<HTMLInputElement>(null);

  const refresh = useCallback(async () => {
    setLoadingStatus(true);
    try {
      const res = await fetch("/api/admin/connector-installer", {
        cache: "no-store",
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = (await res.json()) as ConnectorInstallerStatus;
      setStatus(data);
    } catch (err) {
      toast.error(
        `Could not load installer status: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    } finally {
      setLoadingStatus(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/admin/connector-installer", {
          cache: "no-store",
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const data = (await res.json()) as ConnectorInstallerStatus;
        if (!cancelled) {
          setStatus(data);
          setLoadingStatus(false);
        }
      } catch (err) {
        if (!cancelled) {
          toast.error(
            `Could not load installer status: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
          setLoadingStatus(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  async function handleUpload() {
    if (!selected) {
      toast.error("Pick a .exe file first.");
      return;
    }
    if (!/\.exe$/i.test(selected.name)) {
      toast.error("File must be a Windows .exe.");
      return;
    }
    setUploading(true);
    try {
      const fd = new FormData();
      fd.append("file", selected);
      const res = await fetch("/api/admin/connector-installer", {
        method: "POST",
        body: fd,
      });
      const json = (await res.json().catch(() => null)) as
        | { ok?: boolean; error?: string }
        | null;
      if (!res.ok || !json?.ok) {
        toast.error(json?.error || `Upload failed (HTTP ${res.status})`);
        return;
      }
      toast.success("Connector installer uploaded.");
      setSelected(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
      await refresh();
    } catch (err) {
      toast.error(
        `Upload failed: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      setUploading(false);
    }
  }

  const downloadUrl = origin ? `${origin}/downloads/connector` : "/downloads/connector";

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <div className="flex items-center gap-2">
            <MonitorDown className="h-5 w-5" />
            <CardTitle>Windows Connector Installer</CardTitle>
          </div>
          <CardDescription>
            Upload the signed Windows <code>.exe</code> installer for the
            collector application. Once uploaded it&apos;s served from a
            stable, public URL that admins (and the &ldquo;Download
            Connector&rdquo; button on the Collectors page) can use to
            pull the installer onto a fresh Windows host.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-2">
            <label className="text-sm font-medium">Installer .exe</label>
            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept=".exe,application/vnd.microsoft.portable-executable,application/octet-stream"
                onChange={(e) => setSelected(e.target.files?.[0] ?? null)}
                disabled={uploading}
                className="block w-full max-w-md cursor-pointer rounded-md border border-input bg-background text-sm file:mr-3 file:cursor-pointer file:border-0 file:bg-muted file:px-3 file:py-2 file:text-sm file:font-medium hover:file:bg-muted/80 disabled:cursor-not-allowed disabled:opacity-60"
              />
              <Button
                type="button"
                onClick={handleUpload}
                disabled={!selected || uploading}
              >
                {uploading ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    Uploading…
                  </>
                ) : (
                  <>
                    <Upload className="mr-2 h-4 w-4" />
                    Upload Installer
                  </>
                )}
              </Button>
            </div>
            {selected && !uploading && (
              <p className="text-xs text-muted-foreground">
                Selected: <span className="font-medium">{selected.name}</span>{" "}
                ({formatBytes(selected.size)})
              </p>
            )}
            <p className="text-xs text-muted-foreground">
              Max upload size: 300 MiB. We verify the file starts with the
              <code> MZ </code> PE header before swapping the live copy.
            </p>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div className="flex items-center gap-2">
            <FileDown className="h-5 w-5" />
            <CardTitle>Current Installer</CardTitle>
          </div>
          <CardDescription>
            Metadata for the installer currently being served. The
            download URL is public so it can be hit by a fresh Windows
            box that isn&apos;t logged into the dashboard.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {loadingStatus && !status ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> Loading installer
              status…
            </div>
          ) : !status ? (
            <p className="text-sm text-muted-foreground">
              Could not load installer status.
            </p>
          ) : !status.installed || !status.manifest ? (
            <InstallerEmptyState />
          ) : (
            <InstallerInstalledView
              manifest={status.manifest}
              downloadUrl={downloadUrl}
            />
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function InstallerEmptyState() {
  return (
    <div className="rounded-md border border-dashed p-4 text-sm">
      <div className="flex items-center gap-2 mb-2">
        <AlertTriangle className="h-4 w-4 text-amber-500" />
        <span className="font-medium">No installer uploaded yet</span>
      </div>
      <p className="text-muted-foreground">
        Upload a Windows <code>.exe</code> above to enable the
        &ldquo;Download Connector&rdquo; button on the Collectors page.
      </p>
    </div>
  );
}

function InstallerInstalledView({
  manifest,
  downloadUrl,
}: {
  manifest: ConnectorInstallerManifest;
  downloadUrl: string;
}) {
  const uploadedAt = new Date(manifest.uploaded_at);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Badge className="gap-1" variant="default">
          <CheckCircle2 className="h-3 w-3" /> Installed
        </Badge>
        <span className="text-muted-foreground">
          Uploaded {uploadedAt.toLocaleString()}
          {manifest.uploaded_by_name && (
            <>
              {" "}
              by <span className="font-medium">{manifest.uploaded_by_name}</span>
            </>
          )}
          {" · "}
          original: {manifest.original_filename || "—"} (
          {formatBytes(manifest.size_bytes)})
        </span>
      </div>

      <div className="grid gap-2 text-xs">
        <div className="flex items-center gap-2">
          <span className="w-24 shrink-0 text-muted-foreground">SHA-256</span>
          <code
            className="rounded bg-muted px-2 py-1 font-mono"
            title={manifest.sha256}
          >
            {shortHash(manifest.sha256)}
          </code>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            title="Copy full SHA-256"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(manifest.sha256);
                toast.success("Copied SHA-256");
              } catch {
                toast.error("Could not copy");
              }
            }}
          >
            <Copy className="h-3 w-3" />
          </Button>
        </div>
        <div className="flex items-center gap-2">
          <span className="w-24 shrink-0 text-muted-foreground">Download</span>
          <code className="truncate rounded bg-muted px-2 py-1 font-mono">
            {downloadUrl}
          </code>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            title="Copy download URL"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(downloadUrl);
                toast.success("Copied URL");
              } catch {
                toast.error("Could not copy");
              }
            }}
          >
            <Copy className="h-3 w-3" />
          </Button>
          <a
            href={downloadUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
            title="Open in new tab"
          >
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
        </div>
      </div>
    </div>
  );
}
