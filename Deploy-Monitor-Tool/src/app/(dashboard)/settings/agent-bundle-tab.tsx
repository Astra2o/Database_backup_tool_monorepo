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
  Package,
  Copy,
  CheckCircle2,
  AlertTriangle,
  FileArchive,
  Loader2,
  Terminal,
  ExternalLink,
} from "lucide-react";

/**
 * Shape mirrors `BundleStatus` in `lib/agent-bundle.ts`. Kept inline
 * so the client bundle doesn't drag the server module's `fs` imports
 * through tree-shaking.
 */
interface BundleManifestFile {
  path: string;
  size_bytes: number;
  sha256: string;
}

interface BundleManifest {
  uploaded_at: string;
  uploaded_by_user_id: string | null;
  uploaded_by_name: string | null;
  original_filename: string | null;
  zip_size_bytes: number;
  files: BundleManifestFile[];
}

interface BundleStatus {
  installed: boolean;
  manifest: BundleManifest | null;
  present_files: string[];
}

const EXPECTED_FILES = [
  "install-linux.sh",
  "linux-amd64/ekbak",
  "linux-amd64/ekbak.sha256",
  "linux-arm64/ekbak",
  "linux-arm64/ekbak.sha256",
] as const;

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

function shortHash(h: string): string {
  return h.length > 16 ? `${h.slice(0, 8)}…${h.slice(-8)}` : h;
}

/**
 * Read `window.location.origin` without breaking SSR or triggering a
 * cascading render warning. `useSyncExternalStore` returns the server
 * snapshot during SSR/hydration and the live snapshot on the client,
 * with no `useEffect` setState dance.
 */
const subscribeNoop = () => () => {};
const getOriginSnapshot = () => window.location.origin;
const getOriginServerSnapshot = () => "";

export function AgentBundleTab() {
  const [status, setStatus] = useState<BundleStatus | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [selected, setSelected] = useState<File | null>(null);
  const origin = useSyncExternalStore(
    subscribeNoop,
    getOriginSnapshot,
    getOriginServerSnapshot
  );
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Used after a successful upload to repaint the status card. Kept
  // out of the bootstrap effect so the effect itself doesn't issue
  // any synchronous state updates (per react-hooks/set-state-in-effect).
  const refresh = useCallback(async () => {
    setLoadingStatus(true);
    try {
      const res = await fetch("/api/admin/agent-bundle", { cache: "no-store" });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = (await res.json()) as BundleStatus;
      setStatus(data);
    } catch (err) {
      toast.error(
        `Could not load bundle status: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    } finally {
      setLoadingStatus(false);
    }
  }, []);

  useEffect(() => {
    // All state writes happen *after* the await so the effect body is
    // not synchronously calling setState (silences
    // react-hooks/set-state-in-effect while keeping the bootstrap
    // fetch in the same place).
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/admin/agent-bundle", {
          cache: "no-store",
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const data = (await res.json()) as BundleStatus;
        if (!cancelled) {
          setStatus(data);
          setLoadingStatus(false);
        }
      } catch (err) {
        if (!cancelled) {
          toast.error(
            `Could not load bundle status: ${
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
      toast.error("Pick a .zip file first.");
      return;
    }
    if (!/\.zip$/i.test(selected.name)) {
      toast.error("File must be a .zip archive.");
      return;
    }
    setUploading(true);
    try {
      const fd = new FormData();
      fd.append("file", selected);
      const res = await fetch("/api/admin/agent-bundle", {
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
      toast.success("Agent bundle uploaded and verified.");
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

  const installerUrl = origin
    ? `${origin}/downloads/server-agents/install-linux.sh`
    : "";
  const installSnippet = installerUrl
    ? `curl -fsSL ${installerUrl} | sudo bash`
    : "";

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <div className="flex items-center gap-2">
            <Package className="h-5 w-5" />
            <CardTitle>Agent Install Bundle</CardTitle>
          </div>
          <CardDescription>
            Upload the packaged <code>release/</code> folder as a single
            zip. The dashboard will validate the structure, verify each
            binary&apos;s SHA-256, and serve the contents at stable
            download URLs that the installer script uses.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="rounded-md border bg-muted/30 p-3 text-xs">
            <div className="font-medium mb-1">Required zip layout</div>
            <pre className="font-mono leading-relaxed text-muted-foreground">{`release/
├── install-linux.sh
├── linux-amd64/
│   ├── ekbak
│   └── ekbak.sha256
└── linux-arm64/
    ├── ekbak
    └── ekbak.sha256`}</pre>
            <p className="mt-2 text-muted-foreground">
              You may zip the <code>release/</code> folder itself or its
              contents — both are accepted. Any other file in the zip
              is rejected.
            </p>
          </div>

          <div className="space-y-2">
            <label className="text-sm font-medium">Bundle zip</label>
            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept=".zip,application/zip,application/x-zip-compressed"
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
                    Upload &amp; Install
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
              Max upload size: 100 MiB. The zip is validated entirely in
              memory before anything is written to disk, so a bad bundle
              cannot overwrite the live one.
            </p>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div className="flex items-center gap-2">
            <FileArchive className="h-5 w-5" />
            <CardTitle>Current Bundle</CardTitle>
          </div>
          <CardDescription>
            Metadata for the bundle currently being served. URLs below
            are public on purpose — fresh servers need to fetch them
            without a login.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {loadingStatus && !status ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> Loading bundle
              status…
            </div>
          ) : !status ? (
            <p className="text-sm text-muted-foreground">
              Could not load bundle status.
            </p>
          ) : !status.installed || !status.manifest ? (
            <BundleEmptyState
              missing={EXPECTED_FILES.filter(
                (f) => !status.present_files.includes(f)
              )}
              partial={status.present_files.length > 0}
            />
          ) : (
            <BundleInstalledView
              manifest={status.manifest}
              origin={origin}
              presentFiles={status.present_files}
            />
          )}
        </CardContent>
      </Card>

      {status?.installed && installSnippet && (
        <Card>
          <CardHeader>
            <div className="flex items-center gap-2">
              <Terminal className="h-5 w-5" />
              <CardTitle>One-line install</CardTitle>
            </div>
            <CardDescription>
              Run this on a fresh Linux server to download and execute
              the installer. The script itself fetches the matching
              architecture-specific <code>ekbak</code> binary from the
              same host.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <CopyableCommand value={installSnippet} />
          </CardContent>
        </Card>
      )}
    </div>
  );
}

function BundleEmptyState({
  missing,
  partial,
}: {
  missing: string[];
  partial: boolean;
}) {
  return (
    <div className="rounded-md border border-dashed p-4 text-sm">
      <div className="flex items-center gap-2 mb-2">
        <AlertTriangle className="h-4 w-4 text-amber-500" />
        <span className="font-medium">
          {partial
            ? "Partial / corrupt bundle on disk"
            : "No bundle installed yet"}
        </span>
      </div>
      <p className="text-muted-foreground">
        {partial
          ? "Some files are present but the manifest is missing or incomplete. Re-upload to restore a consistent state."
          : "Upload a zip above to enable the install endpoint."}
      </p>
      {missing.length > 0 && (
        <ul className="mt-2 list-disc list-inside text-xs text-muted-foreground">
          {missing.map((m) => (
            <li key={m}>Missing: {m}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

function BundleInstalledView({
  manifest,
  origin,
  presentFiles,
}: {
  manifest: BundleManifest;
  origin: string;
  presentFiles: string[];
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
            <> by <span className="font-medium">{manifest.uploaded_by_name}</span></>
          )}
          {" · "}
          original: {manifest.original_filename || "—"} (
          {formatBytes(manifest.zip_size_bytes)})
        </span>
      </div>

      <div className="overflow-x-auto rounded-md border">
        <table className="w-full text-sm">
          <thead className="bg-muted/40 text-left">
            <tr>
              <th className="px-3 py-2 font-medium">File</th>
              <th className="px-3 py-2 font-medium">Size</th>
              <th className="px-3 py-2 font-medium">SHA-256</th>
              <th className="px-3 py-2 font-medium">Download URL</th>
            </tr>
          </thead>
          <tbody>
            {manifest.files.map((f) => {
              const url = origin
                ? `${origin}/downloads/server-agents/${f.path}`
                : `/downloads/server-agents/${f.path}`;
              const isPresent = presentFiles.includes(f.path);
              return (
                <tr key={f.path} className="border-t">
                  <td className="px-3 py-2 font-mono text-xs">
                    {f.path}
                    {!isPresent && (
                      <Badge variant="destructive" className="ml-2">
                        missing on disk
                      </Badge>
                    )}
                  </td>
                  <td className="px-3 py-2 text-xs">
                    {formatBytes(f.size_bytes)}
                  </td>
                  <td className="px-3 py-2 font-mono text-xs" title={f.sha256}>
                    {shortHash(f.sha256)}
                  </td>
                  <td className="px-3 py-2">
                    <div className="flex items-center gap-1">
                      <CopyableInline value={url} />
                      <a
                        href={url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                        title="Open in new tab"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                      </a>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function CopyableCommand({ value }: { value: string }) {
  return (
    <div className="flex items-stretch gap-2">
      <code className="flex-1 overflow-x-auto rounded-md border bg-muted/40 px-3 py-2 text-xs font-mono whitespace-nowrap">
        {value}
      </code>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            toast.success("Copied to clipboard");
          } catch {
            toast.error("Could not copy");
          }
        }}
      >
        <Copy className="mr-1 h-3.5 w-3.5" /> Copy
      </Button>
    </div>
  );
}

function CopyableInline({ value }: { value: string }) {
  return (
    <button
      type="button"
      className="inline-flex max-w-md items-center gap-1 truncate rounded border px-2 py-1 text-xs font-mono hover:bg-muted"
      title={`Copy ${value}`}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          toast.success("Copied");
        } catch {
          toast.error("Could not copy");
        }
      }}
    >
      <Copy className="h-3 w-3 shrink-0" />
      <span className="truncate">{value}</span>
    </button>
  );
}
