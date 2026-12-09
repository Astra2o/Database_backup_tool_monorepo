import fs from "fs/promises";
import { createReadStream, createWriteStream } from "fs";
import path from "path";
import { createHash } from "crypto";
import { getSetting } from "@/lib/queries/settings";

/**
 * Resolves the temp directory for backup file storage.
 * Priority: env BACKUP_TEMP_DIR → DB setting → ./storage/temp
 */
export async function getTempDir(): Promise<string> {
  const envDir = process.env.BACKUP_TEMP_DIR;
  if (envDir) return path.resolve(envDir);

  const dbDir = await getSetting("backup_temp_dir");
  if (dbDir) return path.resolve(dbDir);

  return path.resolve("./storage/temp");
}

/**
 * Ensures a directory exists, creating it recursively if needed.
 */
export async function ensureDir(dirPath: string): Promise<void> {
  await fs.mkdir(dirPath, { recursive: true });
}

/**
 * Write a single chunk to the upload's temp directory.
 */
export async function writeChunk(
  uploadId: string,
  chunkIndex: number,
  data: Buffer
): Promise<string> {
  const tempDir = await getTempDir();
  const chunkDir = path.join(tempDir, uploadId);
  await ensureDir(chunkDir);

  const chunkPath = path.join(chunkDir, `${chunkIndex}.part`);
  await fs.writeFile(chunkPath, data);
  return chunkPath;
}

/**
 * Merge all chunks into a single zip file. Returns the path to the
 * merged file.
 *
 * Implementation note — we do NOT use `stream.pipeline()` in the loop.
 * `pipeline()` attaches its own `error` + `close` listeners to the
 * destination stream on every call, and because we pass `{ end: false }`
 * to keep `writeStream` alive across all chunks, those listeners
 * accumulate per chunk and never get cleaned up. With the default
 * 10 MB chunk size, a 1 GB backup hits Node's 10-listener limit
 * after ~5 chunks, triggering `MaxListenersExceededWarning [WriteStream]`
 * spam and pinning a small but growing amount of closure memory per
 * chunk.
 *
 * Instead we manage the per-chunk `readStream` listeners manually
 * (subscribed via `once` and cleared on completion) and only register
 * the long-lived `finish` / `error` listeners on `writeStream` once,
 * after the loop exits. `.pipe()` itself handles backpressure between
 * the read and write streams, so disk-to-disk throughput is unchanged.
 */
export async function mergeChunks(
  uploadId: string,
  backupId: string,
  totalChunks: number
): Promise<string> {
  const tempDir = await getTempDir();
  const chunkDir = path.join(tempDir, uploadId);
  const outputPath = path.join(tempDir, `${backupId}.zip`);

  const writeStream = createWriteStream(outputPath);

  try {
    for (let i = 0; i < totalChunks; i++) {
      const chunkPath = path.join(chunkDir, `${i}.part`);
      const readStream = createReadStream(chunkPath);
      await new Promise<void>((resolve, reject) => {
        const detach = () => {
          readStream.removeListener("end", onEnd);
          readStream.removeListener("error", onError);
          readStream.unpipe(writeStream);
        };
        const onEnd = () => {
          detach();
          resolve();
        };
        const onError = (err: Error) => {
          detach();
          reject(err);
        };
        readStream.once("end", onEnd);
        readStream.once("error", onError);
        readStream.pipe(writeStream, { end: false });
      });
    }

    await new Promise<void>((resolve, reject) => {
      writeStream.once("finish", resolve);
      writeStream.once("error", reject);
      writeStream.end();
    });
  } catch (err) {
    if (!writeStream.destroyed) writeStream.destroy();
    throw err;
  }

  await fs.rm(chunkDir, { recursive: true, force: true });

  return outputPath;
}

/**
 * Compute SHA-256 hash of a file.
 */
export async function computeSha256(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  const stream = createReadStream(filePath);

  return new Promise((resolve, reject) => {
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
}

/**
 * Validate that a file's SHA-256 matches the expected hash.
 */
export async function validateSha256(
  filePath: string,
  expectedHash: string
): Promise<boolean> {
  const actualHash = await computeSha256(filePath);
  return actualHash === expectedHash;
}

/**
 * Get file size in bytes.
 */
export async function getFileSize(filePath: string): Promise<number> {
  const stat = await fs.stat(filePath);
  return stat.size;
}

/**
 * Delete a temp backup file.
 */
export async function deleteTempFile(backupId: string): Promise<void> {
  const tempDir = await getTempDir();
  const filePath = path.join(tempDir, `${backupId}.zip`);
  await fs.unlink(filePath).catch(() => {});
}

/**
 * Get the full path to a backup's temp file.
 */
export async function getBackupFilePath(backupId: string): Promise<string> {
  const tempDir = await getTempDir();
  return path.join(tempDir, `${backupId}.zip`);
}

/**
 * Delete a stale upload's chunk directory.
 */
export async function deleteUploadDir(uploadId: string): Promise<void> {
  const tempDir = await getTempDir();
  const chunkDir = path.join(tempDir, uploadId);
  await fs.rm(chunkDir, { recursive: true, force: true });
}
