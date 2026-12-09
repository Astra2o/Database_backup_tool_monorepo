import { NextResponse } from "next/server";
import { verifyAgentToken } from "@/lib/auth-tokens";
import { getUploadById, incrementReceivedChunks } from "@/lib/queries/backup-uploads";
import { writeChunk } from "@/lib/storage";

export async function POST(request: Request) {
  const auth = verifyAgentToken(request);
  if (!auth) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const formData = await request.formData();
    const uploadId = formData.get("uploadId") as string;
    const chunkIndex = parseInt(formData.get("chunkIndex") as string);
    const chunk = formData.get("chunk") as File;

    if (!uploadId || isNaN(chunkIndex) || !chunk) {
      return NextResponse.json(
        { error: "uploadId, chunkIndex, and chunk are required" },
        { status: 400 }
      );
    }

    const upload = await getUploadById(uploadId);
    if (!upload) {
      return NextResponse.json({ error: "Upload not found" }, { status: 404 });
    }

    if (upload.status === "merged" || upload.status === "failed") {
      return NextResponse.json(
        { error: `Upload is already ${upload.status}` },
        { status: 409 }
      );
    }

    const buffer = Buffer.from(await chunk.arrayBuffer());
    await writeChunk(uploadId, chunkIndex, buffer);
    await incrementReceivedChunks(uploadId);

    return NextResponse.json({
      received: upload.received_chunks + 1,
      total: upload.total_chunks,
    });
  } catch (err) {
    console.error("Backup chunk error:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
