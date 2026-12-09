import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { resolveInstallerFile } from "@/lib/connector-installer";

/**
 * Public Windows connector installer download.
 *
 *   GET/HEAD /downloads/connector
 *
 * Intentionally unauthenticated — a fresh Windows box may need to
 * pull this before being attached to a collector identity. Middleware
 * already excludes `/downloads/*` from auth.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Encode the original filename for both legacy and modern browsers
 * (RFC 5987 + ASCII fallback) so admins can keep version suffixes
 * like `ekbak-connector-1.2.3.exe` in the saved file.
 */
function buildContentDisposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "");
  const encoded = encodeURIComponent(filename).replace(/['()]/g, escape);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export async function GET() {
  const file = await resolveInstallerFile();
  if (!file) {
    return new Response(
      "Connector installer has not been uploaded yet. Ask an admin to upload it in Settings → Connector Installer.",
      {
        status: 404,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      }
    );
  }

  const downloadName = file.manifest.original_filename || "connector-installer.exe";
  const nodeStream = createReadStream(file.absPath);
  const webStream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;
  return new Response(webStream, {
    status: 200,
    headers: {
      "Content-Type": "application/vnd.microsoft.portable-executable",
      "Content-Length": String(file.size),
      "Cache-Control": "no-store",
      "Content-Disposition": buildContentDisposition(downloadName),
    },
  });
}

export async function HEAD() {
  const file = await resolveInstallerFile();
  if (!file) return new Response(null, { status: 404 });
  const downloadName = file.manifest.original_filename || "connector-installer.exe";
  return new Response(null, {
    status: 200,
    headers: {
      "Content-Type": "application/vnd.microsoft.portable-executable",
      "Content-Length": String(file.size),
      "Cache-Control": "no-store",
      "Content-Disposition": buildContentDisposition(downloadName),
      "Accept-Ranges": "none",
    },
  });
}
