import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";

/**
 * Connector installer store.
 *
 * An admin uploads a single Windows `.exe` installer that fresh
 * Windows boxes download from the dashboard to register themselves
 * as collectors. The file is stored verbatim at a fixed location and
 * served publicly so the collector machine doesn't need a login
 * session to fetch it.
 *
 * Unlike the agent bundle, there's only one file and no SHA sidecar
 * to validate against — the admin owns the build pipeline that
 * produced the .exe. We still record a SHA-256 in the manifest so
 * the UI can show it for verification.
 */

/** Hard ceiling on uploaded installer size — Windows installers can
 * be hefty (Electron, bundled runtimes), so allow 300 MiB. */
export const MAX_CONNECTOR_INSTALLER_BYTES = 300 * 1024 * 1024;

/** Fixed on-disk filename inside the storage dir. The original
 * upload name lives in the manifest so the download endpoint can
 * preserve it via Content-Disposition. */
const INSTALLER_FILENAME = "connector-installer.exe";
const MANIFEST_FILENAME = "manifest.json";

export interface ConnectorInstallerManifest {
  uploaded_at: string;
  uploaded_by_user_id: string | null;
  uploaded_by_name: string | null;
  original_filename: string | null;
  size_bytes: number;
  sha256: string;
}

export interface ConnectorInstallerStatus {
  installed: boolean;
  manifest: ConnectorInstallerManifest | null;
}

interface InstallOptions {
  buffer: Buffer;
  originalFilename: string | null;
  uploadedByUserId: string | null;
  uploadedByName: string | null;
}

export type ConnectorInstallerResult =
  | { ok: true; manifest: ConnectorInstallerManifest }
  | { ok: false; error: string };

function getStorageDir(): string {
  return path.join(process.cwd(), "storage", "connector-installer");
}

function getInstallerPath(): string {
  return path.join(getStorageDir(), INSTALLER_FILENAME);
}

function getManifestPath(): string {
  return path.join(getStorageDir(), MANIFEST_FILENAME);
}

export async function readConnectorInstallerStatus(): Promise<ConnectorInstallerStatus> {
  let manifest: ConnectorInstallerManifest | null = null;
  try {
    const raw = await fs.readFile(getManifestPath(), "utf8");
    manifest = JSON.parse(raw) as ConnectorInstallerManifest;
  } catch {
    // No manifest = nothing installed.
  }

  let fileExists = false;
  try {
    const stat = await fs.stat(getInstallerPath());
    fileExists = stat.isFile();
  } catch {
    fileExists = false;
  }

  return {
    installed: manifest !== null && fileExists,
    manifest,
  };
}

/**
 * Resolve the absolute path of the live installer on disk if it
 * exists. Returns `null` when there is nothing to serve.
 */
export async function resolveInstallerFile(): Promise<{
  absPath: string;
  size: number;
  manifest: ConnectorInstallerManifest;
} | null> {
  const status = await readConnectorInstallerStatus();
  if (!status.installed || !status.manifest) return null;
  const abs = getInstallerPath();
  try {
    const stat = await fs.stat(abs);
    if (!stat.isFile()) return null;
    return { absPath: abs, size: stat.size, manifest: status.manifest };
  } catch {
    return null;
  }
}

/**
 * Validate and store an uploaded `.exe` installer. The file is
 * staged in a sibling temp file and renamed atomically so a failed
 * upload can never leave a half-written installer on disk.
 */
export async function installConnectorInstaller(
  opts: InstallOptions
): Promise<ConnectorInstallerResult> {
  if (opts.buffer.length === 0) {
    return { ok: false, error: "Uploaded file is empty." };
  }
  if (opts.buffer.length > MAX_CONNECTOR_INSTALLER_BYTES) {
    return {
      ok: false,
      error: `Installer is larger than the ${Math.round(
        MAX_CONNECTOR_INSTALLER_BYTES / (1024 * 1024)
      )} MiB limit.`,
    };
  }

  // Cheap sanity check: PE executables start with "MZ" (0x4d 0x5a).
  // Saves the admin from accidentally serving a wrongly-renamed
  // archive or text file as the connector .exe.
  if (
    opts.buffer.length < 2 ||
    opts.buffer[0] !== 0x4d ||
    opts.buffer[1] !== 0x5a
  ) {
    return {
      ok: false,
      error: "File does not look like a Windows .exe (missing MZ header).",
    };
  }

  const storageDir = getStorageDir();
  await fs.mkdir(storageDir, { recursive: true });

  const stagingPath = path.join(
    storageDir,
    `${INSTALLER_FILENAME}.staging-${Date.now()}-${randomBytes(4).toString("hex")}`
  );

  try {
    await fs.writeFile(stagingPath, opts.buffer);

    const sha256 = createHash("sha256").update(opts.buffer).digest("hex");
    const manifest: ConnectorInstallerManifest = {
      uploaded_at: new Date().toISOString(),
      uploaded_by_user_id: opts.uploadedByUserId,
      uploaded_by_name: opts.uploadedByName,
      original_filename: opts.originalFilename,
      size_bytes: opts.buffer.length,
      sha256,
    };

    // Atomic swap. fs.rename overwrites the target on POSIX and on
    // Windows when the destination is a regular file, which is all
    // we ever write here.
    await fs.rename(stagingPath, getInstallerPath());
    await fs.writeFile(
      getManifestPath(),
      JSON.stringify(manifest, null, 2),
      "utf8"
    );

    return { ok: true, manifest };
  } catch (err) {
    await fs.rm(stagingPath, { force: true }).catch(() => {});
    return {
      ok: false,
      error: `Failed to write installer to disk: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
}
