import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import { Readable } from "node:stream";
import {
  BUNDLE_FILES,
  resolveBundleFile,
  type BundleRelativePath,
} from "@/lib/agent-bundle";

/**
 * Public server-agent download route.
 *
 *   GET/HEAD /downloads/server-agents/install-linux.sh
 *   GET/HEAD /downloads/server-agents/linux-amd64/ekbak
 *   GET/HEAD /downloads/server-agents/linux-amd64/ekbak.sha256
 *   GET/HEAD /downloads/server-agents/linux-arm64/ekbak
 *   GET/HEAD /downloads/server-agents/linux-arm64/ekbak.sha256
 *
 * Intentionally unauthenticated — the install script is meant to be
 * fetched by `curl` from a fresh server that has no login session.
 * Middleware excludes `/downloads/*` from auth for the same reason.
 *
 * The path is strictly allow-listed against BUNDLE_FILES, so even
 * though `resolveBundleFile` already blocks `..` traversal, no other
 * file under `storage/agent-bundle/` (e.g. `manifest.json`) can leak.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ALLOWED = new Set<string>(BUNDLE_FILES);

function contentTypeFor(relPath: BundleRelativePath): string {
  if (relPath === "install-linux.sh") {
    return "text/x-shellscript; charset=utf-8";
  }
  if (relPath.endsWith(".sha256")) {
    return "text/plain; charset=utf-8";
  }
  // ekbak binaries
  return "application/octet-stream";
}

function downloadFilenameFor(relPath: BundleRelativePath): string {
  // Flatten the path into a friendly filename so a browser save uses
  // the arch-qualified name (`ekbak-linux-amd64`) rather than just
  // `ekbak`, which would clash between the two architectures.
  if (relPath === "install-linux.sh") return "install-linux.sh";
  if (relPath === "linux-amd64/ekbak") return "ekbak-linux-amd64";
  if (relPath === "linux-arm64/ekbak") return "ekbak-linux-arm64";
  if (relPath === "linux-amd64/ekbak.sha256") return "ekbak-linux-amd64.sha256";
  if (relPath === "linux-arm64/ekbak.sha256") return "ekbak-linux-arm64.sha256";
  return relPath;
}

interface ResolvedFile {
  absPath: string;
  size: number;
  relPath: BundleRelativePath;
}

async function resolve(
  pathSegments: string[] | undefined
): Promise<ResolvedFile | { error: string; status: number }> {
  const relRequested = (pathSegments ?? []).join("/");
  if (!ALLOWED.has(relRequested)) {
    return { error: "Not found", status: 404 };
  }
  const abs = resolveBundleFile(relRequested);
  if (!abs) {
    return { error: "Not found", status: 404 };
  }
  let stat;
  try {
    stat = await fs.stat(abs);
  } catch {
    return {
      error:
        "Agent bundle has not been uploaded yet. Ask an admin to upload it in Settings → Agent Bundle.",
      status: 404,
    };
  }
  if (!stat.isFile()) {
    return { error: "Not found", status: 404 };
  }
  return {
    absPath: abs,
    size: stat.size,
    relPath: relRequested as BundleRelativePath,
  };
}

function buildHeaders(file: ResolvedFile, includeBody: boolean): HeadersInit {
  const headers: Record<string, string> = {
    "Content-Type": contentTypeFor(file.relPath),
    "Content-Length": String(file.size),
    "Cache-Control": "no-store",
    // Don't force a download for the .sh and .sha256 files (admins
    // may want to inspect them in-browser) but do for the binaries so
    // they get a sensible filename if clicked from the dashboard.
    "Content-Disposition":
      file.relPath.endsWith("/ekbak")
        ? `attachment; filename="${downloadFilenameFor(file.relPath)}"`
        : `inline; filename="${downloadFilenameFor(file.relPath)}"`,
  };
  if (!includeBody) headers["Accept-Ranges"] = "none";
  return headers;
}

type RouteCtx = { params: Promise<{ path?: string[] }> };

export async function GET(_request: Request, ctx: RouteCtx) {
  const { path: segs } = await ctx.params;
  const r = await resolve(segs);
  if ("error" in r) {
    return new Response(r.error, {
      status: r.status,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  // Stream the file body so multi-megabyte binaries don't get fully
  // buffered in memory. Node's Readable → Web ReadableStream
  // conversion is built-in.
  const nodeStream = createReadStream(r.absPath);
  const webStream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;
  return new Response(webStream, {
    status: 200,
    headers: buildHeaders(r, true),
  });
}

export async function HEAD(_request: Request, ctx: RouteCtx) {
  const { path: segs } = await ctx.params;
  const r = await resolve(segs);
  if ("error" in r) {
    return new Response(null, { status: r.status });
  }
  return new Response(null, {
    status: 200,
    headers: buildHeaders(r, false),
  });
}
