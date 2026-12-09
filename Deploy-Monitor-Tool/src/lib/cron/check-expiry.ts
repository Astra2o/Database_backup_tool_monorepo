import { getSetting } from "@/lib/queries/settings";
import {
  getExpiringServices,
  createNotification,
  hasRecentNotification,
  markNotificationEmailSent,
} from "@/lib/queries/notifications";
import { getAllUsers } from "@/lib/queries/users";
import { sendExpiryDigestEmail } from "@/lib/email";
import { format, differenceInDays } from "date-fns";

export async function runExpiryChecks() {
  const thresholdsStr = await getSetting("expiry_notification_days");
  const thresholds = (thresholdsStr || "30,15,7")
    .split(",")
    .map((s) => parseInt(s.trim()))
    .filter((n) => !isNaN(n))
    .sort((a, b) => b - a);

  const maxDays = Math.max(...thresholds);
  const services = await getExpiringServices(maxDays);

  const recipientsSetting = await getSetting("notification_email_recipients");
  let emailRecipients: string[] = [];

  if (recipientsSetting) {
    emailRecipients = recipientsSetting
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }

  if (emailRecipients.length === 0) {
    const users = await getAllUsers();
    emailRecipients = users.filter((u) => u.is_active).map((u) => u.email);
  }

  let notificationsCreated = 0;
  const emailDigestItems: {
    notificationId: number;
    name: string;
    serviceType: string;
    expiryDate: string;
    daysRemaining: number;
  }[] = [];

  for (const service of services) {
    const expiryDate = new Date(service.expiry_date);
    const daysLeft = differenceInDays(expiryDate, new Date());

    let matchedThreshold = false;
    for (const threshold of thresholds) {
      if (daysLeft <= threshold) {
        matchedThreshold = true;
        break;
      }
    }
    if (!matchedThreshold) continue;

    const type = daysLeft <= 0 ? "expired" : "expiry_warning";

    const alreadyNotified = await hasRecentNotification(service.id, type, 24);
    if (alreadyNotified) continue;

    const message =
      daysLeft <= 0
        ? `${service.name} (${service.service_type}) has expired!`
        : `${service.name} (${service.service_type}) expires in ${daysLeft} day${daysLeft !== 1 ? "s" : ""} on ${format(expiryDate, "MMM d, yyyy")}`;

    const notifId = await createNotification({
      service_id: service.id,
      type,
      message,
    });
    notificationsCreated++;

    emailDigestItems.push({
      notificationId: notifId,
      name: service.name,
      serviceType: service.service_type,
      expiryDate: format(expiryDate, "MMM d, yyyy"),
      daysRemaining: daysLeft,
    });
  }

  let emailsSent = 0;

  if (emailDigestItems.length > 0 && emailRecipients.length > 0) {
    const result = await sendExpiryDigestEmail({
      to: emailRecipients,
      services: emailDigestItems,
    });

    if (result.success && !result.skipped) {
      emailsSent = 1;
      for (const item of emailDigestItems) {
        await markNotificationEmailSent(item.notificationId);
      }
    }
  }

  return {
    success: true,
    servicesChecked: services.length,
    notificationsCreated,
    emailsSent,
    recipientCount: emailRecipients.length,
  };
}
