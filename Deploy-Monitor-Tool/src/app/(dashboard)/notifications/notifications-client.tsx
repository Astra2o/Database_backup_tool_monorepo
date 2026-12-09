"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import {
  markNotificationReadAction,
  markAllNotificationsReadAction,
} from "@/actions/notifications";
import { toast } from "sonner";
import { format } from "date-fns";
import {
  Bell,
  AlertTriangle,
  CheckCircle2,
  Check,
  CheckCheck,
} from "lucide-react";

interface Notification {
  id: number;
  service_id: number;
  type: "expiry_warning" | "expired";
  message: string;
  is_read: boolean;
  created_at: string;
  service_name: string;
  service_type: string;
}

export function NotificationsClient({
  notifications: initialNotifications,
}: {
  notifications: Notification[];
}) {
  const [notifications, setNotifications] = useState(initialNotifications);
  const unreadCount = notifications.filter((n) => !n.is_read).length;

  async function handleMarkRead(id: number) {
    const result = await markNotificationReadAction(id);
    if (result.error) {
      toast.error(result.error);
    } else {
      setNotifications((prev) =>
        prev.map((n) => (n.id === id ? { ...n, is_read: true } : n))
      );
    }
  }

  async function handleMarkAllRead() {
    const result = await markAllNotificationsReadAction();
    if (result.error) {
      toast.error(result.error);
    } else {
      toast.success("All notifications marked as read");
      setNotifications((prev) => prev.map((n) => ({ ...n, is_read: true })));
    }
  }

  return (
    <div className="space-y-4">
      {unreadCount > 0 && (
        <div className="flex items-center justify-between">
          <Badge variant="destructive">{unreadCount} unread</Badge>
          <Button variant="outline" size="sm" onClick={handleMarkAllRead}>
            <CheckCheck className="mr-2 h-4 w-4" /> Mark all as read
          </Button>
        </div>
      )}

      {notifications.length === 0 ? (
        <Card>
          <CardContent className="py-12 text-center">
            <Bell className="mx-auto h-12 w-12 text-muted-foreground/40" />
            <p className="mt-4 text-muted-foreground">No notifications yet</p>
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-2">
          {notifications.map((notif) => (
            <Card
              key={notif.id}
              className={notif.is_read ? "opacity-60" : ""}
            >
              <CardContent className="flex items-start gap-4 py-4">
                <div className="mt-1">
                  {notif.type === "expired" ? (
                    <AlertTriangle className="h-5 w-5 text-destructive" />
                  ) : (
                    <Bell className="h-5 w-5 text-amber-500" />
                  )}
                </div>
                <div className="flex-1 space-y-1">
                  <p className="text-sm font-medium">{notif.message}</p>
                  <p className="text-xs text-muted-foreground">
                    {format(
                      new Date(notif.created_at),
                      "MMM d, yyyy 'at' HH:mm"
                    )}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <Badge
                    variant={notif.type === "expired" ? "destructive" : "secondary"}
                  >
                    {notif.type === "expired" ? "Expired" : "Warning"}
                  </Badge>
                  {!notif.is_read && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => handleMarkRead(notif.id)}
                    >
                      <Check className="h-4 w-4" />
                    </Button>
                  )}
                  {notif.is_read && (
                    <CheckCircle2 className="h-4 w-4 text-muted-foreground" />
                  )}
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
