/**
 * Primary connector offline alert cron.
 *
 * Runs every 5 minutes by default. When the primary connector
 * (priority = 1) stays offline, emails backup alert recipients at
 * the 10, 30, and 60 minute marks — exactly once per threshold per
 * outage. Re-arms after the connector recovers.
 *
 * Uses `offline_since` (first observed down time) rather than raw
 * heartbeat age because SSE disconnect backdates `last_heartbeat_at`.
 */
import {
  getPrimaryCollector,
  setCollectorOfflineState,
} from "@/lib/queries/collectors";
import { getBackupSettings } from "@/lib/queries/settings";
import { sendPrimaryConnectorOfflineEmail } from "@/lib/backup-email";

/** Hardcoded escalation thresholds (minutes). */
const OFFLINE_ALERT_THRESHOLDS_MINUTES = [10, 30, 60] as const;

function isCollectorDown(
  lastHeartbeatAt: Date | null,
  thresholdSeconds: number
): boolean {
  if (!lastHeartbeatAt) return true;
  const ageMs = Date.now() - new Date(lastHeartbeatAt).getTime();
  return ageMs > thresholdSeconds * 1000;
}

function highestCrossedThreshold(offlineMinutes: number): number {
  let highest = 0;
  for (const t of OFFLINE_ALERT_THRESHOLDS_MINUTES) {
    if (offlineMinutes >= t) highest = t;
  }
  return highest;
}

export async function alertPrimaryConnectorOffline() {
  const primary = await getPrimaryCollector();
  if (!primary) {
    return { skipped: true, reason: "no_primary" };
  }

  const settings = await getBackupSettings();
  const thresholdSeconds = settings.backup_collector_offline_threshold_seconds;
  const down = isCollectorDown(primary.last_heartbeat_at, thresholdSeconds);

  if (!down) {
    if (primary.offline_since || primary.offline_alert_level > 0) {
      await setCollectorOfflineState(primary.id, {
        offline_since: null,
        offline_alert_level: 0,
      });
    }
    return { alerted: 0, recovered: true };
  }

  if (!primary.offline_since) {
    await setCollectorOfflineState(primary.id, {
      offline_since: new Date(),
      offline_alert_level: 0,
    });
    return { alerted: 0, stamped: true };
  }

  const offlineMinutes =
    (Date.now() - new Date(primary.offline_since).getTime()) / 60_000;
  const crossed = highestCrossedThreshold(offlineMinutes);
  const currentLevel = primary.offline_alert_level ?? 0;

  if (crossed <= currentLevel) {
    return { alerted: 0, offlineMinutes: Math.floor(offlineMinutes) };
  }

  try {
    await sendPrimaryConnectorOfflineEmail({
      machineName: primary.machine_name,
      offlineMinutes: crossed,
      lastHeartbeatAt: primary.last_heartbeat_at
        ? new Date(primary.last_heartbeat_at).toISOString()
        : null,
    });
    await setCollectorOfflineState(primary.id, {
      offline_since: primary.offline_since,
      offline_alert_level: crossed,
    });
    console.log(
      `[Primary Offline Alert] Sent ${crossed}min alert for ${primary.machine_name}`
    );
    return { alerted: 1, level: crossed };
  } catch (err) {
    console.error(
      `[Primary Offline Alert] Failed for ${primary.machine_name}:`,
      err
    );
    return { alerted: 0, error: true };
  }
}
