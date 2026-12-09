/**
 * Resolves the public URL of this Monitool deployment.
 *
 * Order of precedence (first non-empty wins):
 *
 *   1. `MONITOOL_PUBLIC_URL`   — explicit override, recommended in
 *                                 production where the dashboard sits
 *                                 behind a reverse proxy / custom
 *                                 domain that Auth.js doesn't know
 *                                 about.
 *   2. `AUTH_URL`              — Auth.js v5 convention (mentioned in
 *                                 our `.env.example`).
 *   3. `NEXTAUTH_URL`          — Auth.js v4 / NextAuth older
 *                                 convention. Some older deployments
 *                                 still set only this one.
 *   4. `""`                    — caller is expected to fall back to
 *                                 `window.location.origin` in the
 *                                 browser. Useful for dev / ngrok
 *                                 where there is no fixed URL.
 *
 * The returned value always has the trailing slash stripped so
 * callers can safely concatenate paths like `${url}/downloads/...`.
 *
 * This module is **server-only** — it reads `process.env`, which is
 * not available in the client bundle. Call it from a server component
 * / server action and pass the result to client components as a prop.
 */
export function getMonitoolPublicUrl(): string {
  const candidates = [
    process.env.MONITOOL_PUBLIC_URL,
    process.env.AUTH_URL,
    process.env.NEXTAUTH_URL,
  ];
  for (const raw of candidates) {
    if (!raw) continue;
    const trimmed = raw.trim().replace(/\/+$/, "");
    if (trimmed) return trimmed;
  }
  return "";
}
