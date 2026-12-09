import { NextResponse } from "next/server";
import { verifyAgentToken } from "@/lib/auth-tokens";
import { getBackupJobByJobId, updateJobStatus } from "@/lib/queries/backup-jobs";
import { createUpload } from "@/lib/queries/backup-uploads";
import { getTempDir, ensureDir } from "@/lib/storage";
import { publishJobUpdate } from "@/lib/job-event-bus";
import { randomUUID } from "crypto";
import path from "path";

export async function POST(request: Request) {
  const auth = verifyAgentToken(request);
  if (!auth) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const body = await request.json();
    const { jobId, totalChunks, totalSize, sha256, manifest } = body;

    if (!jobId || !totalChunks) {
      return NextResponse.json(
        { error: "jobId and totalChunks are required" },
        { status: 400 }
      );
    }

    const job = await getBackupJobByJobId(jobId);
    if (!job) {
      return NextResponse.json({ error: "Job not found" }, { status: 404 });
    }

    // Update job status to uploading. This is the canonical
    // local_ready → uploading transition — `dispatchUploadPermits`
    // only flips `upload_permit_sent_at`; the agent's `init` call is
    // what actually moves status forward. Publish so the dashboard
    // shows the upload progress UI instantly + starts the 10-s
    // chunk-progress poll in the SSE route.
    await updateJobStatus(job.id, "uploading");
    publishJobUpdate(job.id);

    const uploadId = randomUUID();
    const tempDir = await getTempDir();
    const uploadDir = path.join(tempDir, uploadId);
    await ensureDir(uploadDir);

    await createUpload({
      upload_id: uploadId,
      job_id: job.id,
      total_chunks: totalChunks,
      expected_size_bytes: totalSize || null,
      temp_path: uploadDir,
    });

    // Store sha256 and manifest in memory/cache for the complete step
    // We'll pass them through the upload_id lookup

    return NextResponse.json({
      uploadId,
      sha256Expected: sha256 || null,
      manifest: manifest || null,
    });
  } catch (err) {
    console.error("Backup init error:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
