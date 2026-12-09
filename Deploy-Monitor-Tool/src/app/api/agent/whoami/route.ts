import { NextResponse } from "next/server";

/**
 * Source-IP discovery helper.
 *
 * The agent calls this endpoint at install time (before /register) to
 * find out which public IP Monitool sees it on. The agent then composes
 * `endpointUrl = https://<that-ip>:<configured-port>` and includes it
 * in the registration payload.
 *
 * No authentication required — only echoes back the caller's address.
 *
 * Behind a reverse proxy / load balancer, ensure `X-Forwarded-For` or
 * `X-Real-IP` is populated upstream and trusted.
 */
export async function GET(request: Request) {
  const ip =
    pickFirstHeader(request, "x-forwarded-for", true) ||
    pickFirstHeader(request, "x-real-ip") ||
    pickFirstHeader(request, "cf-connecting-ip") ||
    "unknown";

  return NextResponse.json({ ip });
}

function pickFirstHeader(
  req: Request,
  name: string,
  splitCommas = false
): string | null {
  const v = req.headers.get(name);
  if (!v) return null;
  if (splitCommas) {
    const first = v.split(",")[0]?.trim();
    return first || null;
  }
  return v.trim();
}
