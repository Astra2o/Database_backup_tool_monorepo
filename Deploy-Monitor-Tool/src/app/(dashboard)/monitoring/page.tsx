import {
  getAllMonitoredSites,
  getMonitoringStats,
  getAllMonitorEmails,
  getMonitorAlerts,
} from "@/lib/queries/monitoring";
import { MonitoringClient } from "./monitoring-client";

export const dynamic = "force-dynamic";

export default async function MonitoringPage() {
  const [sites, stats, emails, alerts] = await Promise.all([
    getAllMonitoredSites(),
    getMonitoringStats(),
    getAllMonitorEmails(),
    getMonitorAlerts(50),
  ]);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Site Monitoring</h1>
        <p className="text-muted-foreground">
          Monitor your websites and get alerted when they go down
        </p>
      </div>
      <MonitoringClient
        sites={JSON.parse(JSON.stringify(sites))}
        stats={JSON.parse(JSON.stringify(stats))}
        emails={JSON.parse(JSON.stringify(emails))}
        alerts={JSON.parse(JSON.stringify(alerts))}
      />
    </div>
  );
}
