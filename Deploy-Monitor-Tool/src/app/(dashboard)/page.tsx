import { getServiceStats, getServices } from "@/lib/queries/services";
import { getSetting } from "@/lib/queries/settings";
import { DashboardClient } from "./dashboard-client";

export const dynamic = "force-dynamic";

export default async function DashboardPage() {
  const thresholdStr = await getSetting("expiry_notification_days");
  const maxThreshold = Math.max(
    ...(thresholdStr || "30")
      .split(",")
      .map((s) => parseInt(s.trim()))
      .filter((n) => !isNaN(n))
  );

  const [stats, expiringServices] = await Promise.all([
    getServiceStats(maxThreshold),
    getServices({ expiringWithinDays: maxThreshold }),
  ]);

  return (
    <DashboardClient
      stats={JSON.parse(JSON.stringify(stats))}
      expiringServices={JSON.parse(JSON.stringify(expiringServices))}
      threshold={maxThreshold}
    />
  );
}
