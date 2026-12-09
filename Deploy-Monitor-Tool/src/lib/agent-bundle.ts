import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import AdmZip from "adm-zip";

/**
 * Server-side agent bundle store.
 *
 * An admin uploads a single zip containing the Linux installer + the
 * pre-built `ekbak` binaries for amd64/arm64. We unpack it to a fixed
 * directory under the project's storage root and serve those files
 * publicly so a fresh server can `curl … | bash` the install script.
 *
 * The bundle is treated as an indivisible drop: every required entry
 * must be present, every binary's content must hash to the value in
 * its `.sha256` sidecar, and the zip must not carry any unrelated
 * files. We extract atomically (temp dir → rename) so a partial upload
 * can't ever serve a half-installed bundle.
 */

export const BUNDLE_FILES = [
  "install-linux.sh",
  "linux-amd64/ekbak",
  "linux-amd64/ekbak.sha256",
  "linux-arm64/ekbak",
  "linux-arm64/ekbak.sha256",
] as const;

export type BundleRelativePath = (typeof BUNDLE_FILES)[number];

/** Files that should be marked executable after extraction (chmod 0o755). */
const EXECUTABLE_FILES: ReadonlySet<string> = new Set([
  "install-linux.sh",
  "linux-amd64/ekbak",
  "linux-amd64/ekbak.sha256" /* harmless if marked; sha256 sidecars are text */,
  "linux-arm64/ekbak",
  "linux-arm64/ekbak.sha256",
]);

/** Hard ceiling on uploaded zip size — generous so admins don't hit it. */
export const MAX_BUNDLE_ZIP_BYTES = 100 * 1024 * 1024; // 100 MiB

export interface BundleManifest {
  /** ISO timestamp the bundle was extracted to disk. */
  uploaded_at: string;
  /** ID of the admin who uploaded it (string for consistency with auth). */
  uploaded_by_user_id: string | null;
  /** Admin's display name at upload time. */
  uploaded_by_name: string | null;
  /** Original zip filename as reported by the browser. */
  original_filename: string | null;
  /** Uploaded zip size in bytes (sum of all entries is in `files[]`). */
  zip_size_bytes: number;
  files: BundleManifestFile[];
}

export interface BundleManifestFile {
  /** Relative path inside the bundle, always forward-slash. */
  path: BundleRelativePath;
  size_bytes: number;
  /** SHA-256 hex (lowercase). For binaries, validated against `.sha256` sidecar at upload time. */
  sha256: string;
}

export interface BundleStatus {
  installed: boolean;
  manifest: BundleManifest | null;
  /** Files that exist on disk right now (defensive check against tampering). */
  present_files: BundleRelativePath[];
}

export interface BundleInstallResult {
  ok: true;
  manifest: BundleManifest;
}

export interface BundleInstallError {
  ok: false;
  error: string;
}

// ─── Path helpers ──────────────────────────────────────────────────

/**
 * Root for the live, served bundle. `process.cwd()` is the project
 * directory in both `next dev` and `next start`, which is what we
 * want — uploads survive restarts but not container rebuilds (admins
 * re-upload on a fresh deploy).
 */
export function getBundleDir(): string {
  return path.join(process.cwd(), "storage", "agent-bundle");
}

function getManifestPath(): string {
  return path.join(getBundleDir(), "manifest.json");
}

/**
 * Resolve a public-facing relative path to its absolute disk path,
 * rejecting anything that escapes the bundle directory. Callers must
 * still verify the result against `BUNDLE_FILES` if they want strict
 * allow-listing — this helper only guards against path traversal.
 */
export function resolveBundleFile(relPath: string): string | null {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized.includes("..")) return null;
  const root = getBundleDir();
  const abs = path.resolve(root, normalized);
  // Ensure abs stays under root (defence-in-depth on top of the ".." check).
  const rel = path.relative(root, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return abs;
}

// ─── Status / read ─────────────────────────────────────────────────

export async function readBundleStatus(): Promise<BundleStatus> {
  const manifestPath = getManifestPath();
  let manifest: BundleManifest | null = null;
  try {
    const raw = await fs.readFile(manifestPath, "utf8");
    manifest = JSON.parse(raw) as BundleManifest;
  } catch {
    // No manifest = nothing installed (or partial). present_files
    // still scans the dir so a corrupt install surfaces in the UI.
  }

  const present: BundleRelativePath[] = [];
  for (const f of BUNDLE_FILES) {
    try {
      await fs.access(path.join(getBundleDir(), f));
      present.push(f);
    } catch {
      // skip
    }
  }

  return {
    installed: manifest !== null && present.length === BUNDLE_FILES.length,
    manifest,
    present_files: present,
  };
}

// ─── Install (validate + extract) ──────────────────────────────────

interface InstallOptions {
  zipBuffer: Buffer;
  originalFilename: string | null;
  uploadedByUserId: string | null;
  uploadedByName: string | null;
}

/**
 * Validate and install an uploaded bundle zip.
 *
 * Returns a discriminated union: callers should surface `.error` to
 * the admin UI rather than logging because all error strings here are
 * already human-friendly.
 */
export async function installBundle(
  opts: InstallOptions
): Promise<BundleInstallResult | BundleInstallError> {
  if (opts.zipBuffer.length === 0) {
    return { ok: false, error: "Uploaded file is empty." };
  }
  if (opts.zipBuffer.length > MAX_BUNDLE_ZIP_BYTES) {
    return {
      ok: false,
      error: `Zip is larger than the ${Math.round(
        MAX_BUNDLE_ZIP_BYTES / (1024 * 1024)
      )} MiB limit.`,
    };
  }

  // 1. Parse the zip. AdmZip throws on a malformed central directory.
  let zip: AdmZip;
  try {
    zip = new AdmZip(opts.zipBuffer);
  } catch (err) {
    return {
      ok: false,
      error: `Could not read the file as a zip archive: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }

  // 2. Collect file entries (skip directory entries), normalise to
  //    forward slashes, and detect an optional single wrapper folder
  //    (admins commonly zip the `release/` directory itself rather
  //    than its contents).
  const rawEntries = zip
    .getEntries()
    .filter((e) => !e.isDirectory)
    .map((e) => ({
      entry: e,
      normalised: e.entryName.replace(/\\/g, "/").replace(/^\/+/, ""),
    }))
    // Strip Apple/Windows metadata cruft so the strict allow-list
    // doesn't fail on `__MACOSX/…` or `Thumbs.db` noise that the OS
    // injects without the admin knowing.
    .filter(
      ({ normalised }) =>
        !normalised.startsWith("__MACOSX/") &&
        !normalised.endsWith("/.DS_Store") &&
        !normalised.endsWith("/Thumbs.db") &&
        normalised !== ".DS_Store" &&
        normalised !== "Thumbs.db"
    );

  if (rawEntries.length === 0) {
    return { ok: false, error: "The zip is empty." };
  }

  const stripPrefix = detectSingleWrapper(rawEntries.map((e) => e.normalised));
  const entries = rawEntries.map((e) => ({
    entry: e.entry,
    relPath: stripPrefix ? e.normalised.slice(stripPrefix.length) : e.normalised,
  }));

  // 3. Strict allow-list — every entry must be one of BUNDLE_FILES.
  const allowed = new Set<string>(BUNDLE_FILES);
  const seen = new Set<string>();
  const extras: string[] = [];
  for (const { relPath } of entries) {
    if (!allowed.has(relPath)) {
      extras.push(relPath || "(empty)");
      continue;
    }
    if (seen.has(relPath)) {
      return {
        ok: false,
        error: `Duplicate entry in zip: "${relPath}".`,
      };
    }
    seen.add(relPath);
  }
  if (extras.length > 0) {
    return {
      ok: false,
      error:
        "Zip contains unexpected files: " +
        extras.slice(0, 5).join(", ") +
        (extras.length > 5 ? `, … (+${extras.length - 5} more)` : "") +
        ". Only the documented bundle files are allowed.",
    };
  }
  const missing = BUNDLE_FILES.filter((f) => !seen.has(f));
  if (missing.length > 0) {
    return {
      ok: false,
      error: "Zip is missing required files: " + missing.join(", "),
    };
  }

  // 4. Extract contents into memory & hash. Bundle is small enough
  //    (~15 MiB) that buffering everything is simpler than streaming
  //    and lets us validate hashes before touching the live dir.
  const fileBuffers = new Map<BundleRelativePath, Buffer>();
  for (const { entry, relPath } of entries) {
    const data = entry.getData();
    fileBuffers.set(relPath as BundleRelativePath, data);
  }

  // 5. Validate SHA-256 sidecars against actual binary content.
  for (const arch of ["linux-amd64", "linux-arm64"] as const) {
    const binPath = `${arch}/ekbak` as BundleRelativePath;
    const shaPath = `${arch}/ekbak.sha256` as BundleRelativePath;
    const bin = fileBuffers.get(binPath)!;
    const sha = fileBuffers.get(shaPath)!;

    const expected = parseSha256Sidecar(sha.toString("utf8"));
    if (!expected) {
      return {
        ok: false,
        error: `Could not parse ${shaPath} — expected a 64-character SHA-256 hex string (optionally followed by a filename).`,
      };
    }
    const actual = createHash("sha256").update(bin).digest("hex");
    if (actual.toLowerCase() !== expected.toLowerCase()) {
      return {
        ok: false,
        error: `${arch} binary checksum mismatch — ${shaPath} expects ${expected}, but the binary hashes to ${actual}.`,
      };
    }
  }

  // 6. Sanity-check the installer is a shell script (catches the
  //    classic "uploaded the wrong file" mistake before we serve it).
  const installer = fileBuffers.get("install-linux.sh")!;
  const firstBytes = installer.subarray(0, 2).toString("utf8");
  if (firstBytes !== "#!") {
    return {
      ok: false,
      error: "install-linux.sh does not start with a `#!` shebang.",
    };
  }

  // 7. Atomic install: write into a sibling temp dir, then rename.
  const bundleDir = getBundleDir();
  const parentDir = path.dirname(bundleDir);
  await fs.mkdir(parentDir, { recursive: true });

  const stagingDir = path.join(
    parentDir,
    `agent-bundle.staging-${Date.now()}-${randomBytes(4).toString("hex")}`
  );
  // Also reserve a name to move the old bundle out of the way before
  // we rename staging into place. Two-step rename keeps the swap
  // atomic on POSIX and best-effort on Windows.
  const oldDir = path.join(
    parentDir,
    `agent-bundle.old-${Date.now()}-${randomBytes(4).toString("hex")}`
  );

  try {
    await fs.mkdir(stagingDir, { recursive: true });
    const manifestFiles: BundleManifestFile[] = [];

    for (const rel of BUNDLE_FILES) {
      const data = fileBuffers.get(rel)!;
      const abs = path.join(stagingDir, rel);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, data);
      if (EXECUTABLE_FILES.has(rel)) {
        // chmod is a no-op on Windows but harmless; on Linux the
        // installer + binary need +x to be invokable directly.
        await fs.chmod(abs, 0o755).catch(() => {});
      }
      manifestFiles.push({
        path: rel,
        size_bytes: data.length,
        sha256: createHash("sha256").update(data).digest("hex"),
      });
    }

    const manifest: BundleManifest = {
      uploaded_at: new Date().toISOString(),
      uploaded_by_user_id: opts.uploadedByUserId,
      uploaded_by_name: opts.uploadedByName,
      original_filename: opts.originalFilename,
      zip_size_bytes: opts.zipBuffer.length,
      files: manifestFiles,
    };
    await fs.writeFile(
      path.join(stagingDir, "manifest.json"),
      JSON.stringify(manifest, null, 2),
      "utf8"
    );

    // Swap into place. If the live dir doesn't exist yet, just
    // rename staging straight in.
    const liveExists = await pathExists(bundleDir);
    if (liveExists) {
      await fs.rename(bundleDir, oldDir);
    }
    try {
      await fs.rename(stagingDir, bundleDir);
    } catch (err) {
      // Rename failed after we moved the live dir out — try to put
      // the old one back so the admin isn't left with no bundle.
      if (liveExists) {
        await fs.rename(oldDir, bundleDir).catch(() => {});
      }
      throw err;
    }
    if (liveExists) {
      await fs.rm(oldDir, { recursive: true, force: true }).catch(() => {});
    }

    return { ok: true, manifest };
  } catch (err) {
    await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    return {
      ok: false,
      error: `Failed to write bundle to disk: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
}

// ─── Internal helpers ──────────────────────────────────────────────

/**
 * If every entry in the zip lives under the same single top-level
 * directory (e.g. `release/install-linux.sh`, `release/linux-amd64/…`)
 * return that prefix including the trailing slash so the caller can
 * strip it. Returns `null` if the entries are mixed or already at the
 * zip root.
 */
function detectSingleWrapper(paths: string[]): string | null {
  if (paths.length === 0) return null;
  const firstSlash = paths[0].indexOf("/");
  if (firstSlash === -1) return null;
  const candidate = paths[0].slice(0, firstSlash + 1); // include "/"
  for (const p of paths) {
    if (!p.startsWith(candidate)) return null;
  }
  return candidate;
}

/**
 * `.sha256` sidecar files written by `sha256sum` look like:
 *
 *   <64-hex>  filename
 *
 * Some tools omit the filename or use CRLF. Extract the hex part
 * leniently but reject anything that isn't exactly 64 hex chars.
 */
function parseSha256Sidecar(content: string): string | null {
  const trimmed = content.trim();
  if (!trimmed) return null;
  const firstToken = trimmed.split(/\s+/)[0];
  if (!/^[0-9a-fA-F]{64}$/.test(firstToken)) return null;
  return firstToken;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}
