import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import {
  installBundle,
  readBundleStatus,
  MAX_BUNDLE_ZIP_BYTES,
} from "@/lib/agent-bundle";

/**
 * Admin-only API for managing the uploaded agent install bundle.
 *
 *   GET  → current bundle status (manifest + on-disk file presence)
 *   POST → multipart upload (`file` field) of a new bundle zip
 *
 * The actual binary serving for `ekbak` etc. lives in
 * `app/downloads/server-agents/[...path]/route.ts` so install scripts
 * can fetch without auth. This route exists only for the admin
 * dashboard.
 */
export const runtime = "nodejs";
// Bundle uploads are admin-triggered with rare cadence; cache nothing.
export const dynamic = "force-dynamic";

export async function GET() {
  const session = await auth();
  if (!session || session.user.role !== "admin") {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const status = await readBundleStatus();
  return NextResponse.json(status);
}

export async function POST(request: Request) {
  const session = await auth();
  if (!session || session.user.role !== "admin") {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch (err) {
    return NextResponse.json(
      {
        error: `Could not read uploaded form: ${
          err instanceof Error ? err.message : String(err)
        }`,
      },
      { status: 400 }
    );
  }

  const file = formData.get("file");
  if (!file || typeof file === "string") {
    return NextResponse.json(
      { error: 'Missing "file" field in upload.' },
      { status: 400 }
    );
  }
  if (file.size === 0) {
    return NextResponse.json(
      { error: "Uploaded file is empty." },
      { status: 400 }
    );
  }
  if (file.size > MAX_BUNDLE_ZIP_BYTES) {
    return NextResponse.json(
      {
        error: `Zip is larger than the ${Math.round(
          MAX_BUNDLE_ZIP_BYTES / (1024 * 1024)
        )} MiB limit.`,
      },
      { status: 413 }
    );
  }

  const zipBuffer = Buffer.from(await file.arrayBuffer());
  const result = await installBundle({
    zipBuffer,
    originalFilename: file.name || null,
    uploadedByUserId: session.user.id ?? null,
    uploadedByName: session.user.name ?? null,
  });

  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: 400 });
  }
  return NextResponse.json({ ok: true, manifest: result.manifest });
}
