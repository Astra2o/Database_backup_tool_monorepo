import { NextResponse } from "next/server";
import { verifyAgentToken } from "@/lib/auth-tokens";
import { getUploadById, updateUploadStatus } from "@/lib/queries/backup-uploads";
import { getBackupJobById, updateJobStatus } from "@/lib/queries/backup-jobs";
import { createBackup } from "@/lib/queries/backups";
import { mergeChunks, computeSha256, getFileSize } from "@/lib/storage";
import { sendPartialBackupEmail } from "@/lib/backup-email";
import { publishJobUpdate } from "@/lib/job-event-bus";
import { randomUUID } from "crypto";
import { format } from "date-fns";

export async function POST(request: Request) {
  const auth = verifyAgentToken(request);
  if (!auth) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const body = await request.json();
    const { uploadId, sha256, manifest } = body;

    if (!uploadId) {
      return NextResponse.json(
        { error: "uploadId is required" },
        { status: 400 }
      );
    }

    const upload = await getUploadById(uploadId);
    if (!upload) {
      return NextResponse.json({ error: "Upload not found" }, { status: 404 });
    }

    if (upload.received_chunks < upload.total_chunks) {
      return NextResponse.json(
        {
          error: `Not all chunks received: ${upload.received_chunks}/${upload.total_chunks}`,
        },
        { status: 400 }
      );
    }

    const job = await getBackupJobById(upload.job_id);
    if (!job) {
      return NextResponse.json({ error: "Job not found" }, { status: 404 });
    }

    // Merge chunks
    const backupId = randomUUID();
    const mergedPath = await mergeChunks(uploadId, backupId, upload.total_chunks);

    // Validate SHA-256
    if (sha256) {
      const actualHash = await computeSha256(mergedPath);
      if (actualHash !== sha256) {
        await updateUploadStatus(uploadId, "failed");
        await updateJobStatus(job.id, "failed", {
          error_message: `SHA-256 mismatch: expected ${sha256}, got ${actualHash}`,
        });
        publishJobUpdate(job.id);
        return NextResponse.json(
          { error: "SHA-256 validation failed" },
          { status: 400 }
        );
      }
    }

    const fileSize = await getFileSize(mergedPath);
    const computedSha = sha256 || (await computeSha256(mergedPath));

    // Check if this is a partial backup (manifest indicates failures)
    let isPartial = false;
    let partialReason: string | null = null;
    if (manifest) {
      const parsedManifest = typeof manifest === "string" ? JSON.parse(manifest) : manifest;
      if (parsedManifest.failed && parsedManifest.failed.length > 0) {
        isPartial = true;
        partialReason = `${parsedManifest.failed.length} database(s) failed: ${parsedManifest.failed.map((f: { db: string }) => f.db).join(", ")}`;
      }
    }

    // Create backup record
    const fileName = `${format(new Date(), "yyyy-MM-dd_HH-mm")}.zip`;
    await createBackup({
      backup_id: backupId,
      job_id: job.id,
      server_id: job.server_id,
      file_name: fileName,
      file_size: fileSize,
      sha256: computedSha,
      manifest: manifest ? (typeof manifest === "string" ? manifest : JSON.stringify(manifest)) : "{}",
      status: isPartial ? "partial" : "available",
      partial_reason: partialReason,
    });

    // Update upload and job status
    await updateUploadStatus(uploadId, "merged");
    await updateJobStatus(job.id, "completed");
    // Final transition — push to live dashboards before email fan-out
    // so the operator sees "completed" the instant we know it. The
    // SSE route's terminal-state handling will also `done` + close
    // the stream after this snapshot.
    publishJobUpdate(job.id);

    // Send partial alert if needed
    if (isPartial && partialReason) {
      await sendPartialBackupEmail({
        serverName: job.server_name || `Server #${job.server_id}`,
        reason: partialReason,
      });
    }

    return NextResponse.json({
      backupId,
      fileName,
      fileSize,
      sha256: computedSha,
      status: isPartial ? "partial" : "available",
    });
  } catch (err) {
    console.error("Backup complete error:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
