import { NextResponse } from "next/server";
import { getCollectors, updateCollector } from "@/lib/queries/collectors";
import { verifyActivationKey, signCollectorToken, hashToken } from "@/lib/auth-tokens";
import { getBackupSettings } from "@/lib/queries/settings";

/**
 * Trade a one-time activation key for a long-lived JWT.
 *
 * The Phase 1 response now also carries a `settings` block so the
 * connector can pick up its polling / SSE / cache cadence from the
 * server without needing a binary update.
 *
 * Wire spec: `docs/db-backup/connectors/api-spec.md` §1.
 */
export async function POST(request: Request) {
  try {
    const body = await request.json();
    const { activationKey, machineName } = body;

    if (!activationKey || !machineName) {
      return NextResponse.json(
        { error: "activationKey and machineName are required" },
        { status: 400 }
      );
    }

    const collectors = await getCollectors();
    let matchedCollector = null;

    for (const collector of collectors) {
      if (collector.activation_key_hash && !collector.token_hash) {
        const isMatch = await verifyActivationKey(
          activationKey,
          collector.activation_key_hash
        );
        if (isMatch) {
          matchedCollector = collector;
          break;
        }
      }
    }

    if (!matchedCollector) {
      return NextResponse.json(
        { error: "Invalid or already used activation key" },
        { status: 401 }
      );
    }

    const token = signCollectorToken(matchedCollector.collector_id);
    const tokenHash = await hashToken(token);

    await updateCollector(matchedCollector.id, {
      machine_name: machineName,
      token_hash: tokenHash,
      activation_key_hash: null,
    });

    const settings = await getBackupSettings();
    // Lifetime token — see `signCollectorToken`. The `tokenExpiresAt`
    // field is kept in the response for wire-compat with existing
    // connector binaries, but `null` is the explicit "no expiry"
    // signal. Revocation is enforced by `authenticateCollector()` on
    // every authenticated request (deactivate / soft-delete in the
    // admin dashboard surfaces as a 401 with `reason: "DEACTIVATED"`
    // or `"REVOKED"`).
    return NextResponse.json({
      collectorId: matchedCollector.collector_id,
      token,
      tokenExpiresAt: null,
      settings: {
        pollIntervalSeconds: settings.backup_collector_polling_interval_seconds,
        sseKeepaliveSeconds: 30,
        serversCacheTtlSeconds: settings.backup_collector_servers_cache_ttl_seconds,
      },
    });
  } catch (err) {
    console.error("Collector registration error:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
