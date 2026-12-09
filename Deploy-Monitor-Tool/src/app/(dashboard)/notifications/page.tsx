import { getNotifications } from "@/lib/queries/notifications";
import { NotificationsClient } from "./notifications-client";

export const dynamic = "force-dynamic";

export default async function NotificationsPage() {
  const notifications = await getNotifications();

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Notifications</h1>
        <p className="text-muted-foreground">
          Service expiry alerts and system notifications
        </p>
      </div>
      <NotificationsClient
        notifications={JSON.parse(JSON.stringify(notifications))}
      />
    </div>
  );
}
