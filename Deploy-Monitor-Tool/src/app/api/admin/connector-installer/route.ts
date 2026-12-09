import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import {
  installConnectorInstaller,
  readConnectorInstallerStatus,
  MAX_CONNECTOR_INSTALLER_BYTES,
} from "@/lib/connector-installer";

/**
 * Admin-only API for managing the uploaded Windows connector
 * installer (.exe).
 *
 *   GET  → current installer status (manifest)
 *   POST → multipart upload (`file` field) of a new installer
 *
 * The public download endpoint that serves the .exe to the
 * collector machine lives at `app/downloads/connector/route.ts`.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const session = await auth();
  if (!session || session.user.role !== "admin") {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const status = await readConnectorInstallerStatus();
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
  if (file.size > MAX_CONNECTOR_INSTALLER_BYTES) {
    return NextResponse.json(
      {
        error: `File is larger than the ${Math.round(
          MAX_CONNECTOR_INSTALLER_BYTES / (1024 * 1024)
        )} MiB limit.`,
      },
      { status: 413 }
    );
  }
  if (!/\.exe$/i.test(file.name)) {
    return NextResponse.json(
      { error: "Uploaded file must have a .exe extension." },
      { status: 400 }
    );
  }

  const buffer = Buffer.from(await file.arrayBuffer());
  const result = await installConnectorInstaller({
    buffer,
    originalFilename: file.name || null,
    uploadedByUserId: session.user.id ?? null,
    uploadedByName: session.user.name ?? null,
  });

  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: 400 });
  }
  return NextResponse.json({ ok: true, manifest: result.manifest });
}
