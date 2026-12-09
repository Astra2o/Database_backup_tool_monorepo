import nodemailer from "nodemailer";

function getTransporter() {
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST || "smtp.gmail.com",
    port: parseInt(process.env.SMTP_PORT || "587"),
    secure: process.env.SMTP_SECURE === "true",
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
  });
}

export async function sendExpiryNotificationEmail({
  to,
  serviceName,
  serviceType,
  expiryDate,
  daysRemaining,
}: {
  to: string[];
  serviceName: string;
  serviceType: string;
  expiryDate: string;
  daysRemaining: number;
}) {
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
    console.log(
      `[Email Skipped] SMTP not configured. Would notify ${to.join(", ")} about ${serviceName} expiring in ${daysRemaining} days`
    );
    return { success: true, skipped: true };
  }

  try {
    const transporter = getTransporter();
    await transporter.sendMail({
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to: to.join(", "),
      subject:
        daysRemaining <= 0
          ? `🚨 Service Expired: ${serviceName}`
          : `⚠ Service Expiring: ${serviceName} (${daysRemaining} days)`,
      html: `
        <div style="font-family: 'Plus Jakarta Sans', sans-serif; max-width: 600px; margin: 0 auto; padding: 24px;">
          <div style="background: ${daysRemaining <= 0 ? "#fef2f2" : "#fffbeb"}; border: 1px solid ${daysRemaining <= 0 ? "#fecaca" : "#fde68a"}; border-radius: 8px; padding: 20px; margin-bottom: 20px;">
            <h2 style="color: ${daysRemaining <= 0 ? "#dc2626" : "#d97706"}; margin: 0 0 8px 0; font-size: 18px;">
              ${daysRemaining <= 0 ? "Service Expired" : "Service Expiry Warning"}
            </h2>
            <p style="color: #57534e; margin: 0; font-size: 14px;">
              ${daysRemaining <= 0 ? "The following service has expired and needs immediate attention:" : "The following service is expiring soon:"}
            </p>
          </div>
          <table style="border-collapse: collapse; width: 100%; font-size: 14px;">
            <tr>
              <td style="padding: 10px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4; width: 140px;">Service</td>
              <td style="padding: 10px 12px; border: 1px solid #e7e5e4;">${serviceName}</td>
            </tr>
            <tr>
              <td style="padding: 10px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4;">Type</td>
              <td style="padding: 10px 12px; border: 1px solid #e7e5e4;">${serviceType}</td>
            </tr>
            <tr>
              <td style="padding: 10px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4;">Expiry Date</td>
              <td style="padding: 10px 12px; border: 1px solid #e7e5e4;">${expiryDate}</td>
            </tr>
            <tr>
              <td style="padding: 10px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4;">Days Remaining</td>
              <td style="padding: 10px 12px; border: 1px solid #e7e5e4; color: ${daysRemaining <= 0 ? "#dc2626" : daysRemaining <= 7 ? "#d97706" : "#1c1917"}; font-weight: 600;">
                ${daysRemaining <= 0 ? "EXPIRED" : `${daysRemaining} day${daysRemaining !== 1 ? "s" : ""}`}
              </td>
            </tr>
          </table>
          <p style="margin-top: 20px; color: #78716c; font-size: 13px;">
            Please take action to renew this service before it is deleted.
          </p>
          <hr style="border: none; border-top: 1px solid #e7e5e4; margin: 20px 0;" />
          <p style="color: #a8a29e; font-size: 12px; margin: 0;">
            — Deployment Monitor
          </p>
        </div>
      `,
    });
    return { success: true };
  } catch (err) {
    console.error("Failed to send email:", err);
    return { success: false, error: err };
  }
}

export async function sendExpiryDigestEmail({
  to,
  services,
}: {
  to: string[];
  services: {
    name: string;
    serviceType: string;
    expiryDate: string;
    daysRemaining: number;
  }[];
}) {
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
    console.log(
      `[Email Skipped] SMTP not configured. Would send digest for ${services.length} services to ${to.join(", ")}`
    );
    return { success: true, skipped: true };
  }

  if (services.length === 0) return { success: true, skipped: true };

  const expiredCount = services.filter((s) => s.daysRemaining <= 0).length;
  const warningCount = services.length - expiredCount;

  const rows = services
    .map(
      (s) => `
      <tr>
        <td style="padding: 8px 12px; border: 1px solid #e7e5e4; font-weight: 500;">${s.name}</td>
        <td style="padding: 8px 12px; border: 1px solid #e7e5e4;">${s.serviceType}</td>
        <td style="padding: 8px 12px; border: 1px solid #e7e5e4;">${s.expiryDate}</td>
        <td style="padding: 8px 12px; border: 1px solid #e7e5e4; color: ${s.daysRemaining <= 0 ? "#dc2626" : s.daysRemaining <= 7 ? "#d97706" : "#1c1917"}; font-weight: 600;">
          ${s.daysRemaining <= 0 ? "EXPIRED" : `${s.daysRemaining}d`}
        </td>
      </tr>`
    )
    .join("");

  try {
    const transporter = getTransporter();
    await transporter.sendMail({
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to: to.join(", "),
      subject: `Deployment Monitor: ${services.length} service${services.length !== 1 ? "s" : ""} need attention`,
      html: `
        <div style="font-family: 'Plus Jakarta Sans', sans-serif; max-width: 640px; margin: 0 auto; padding: 24px;">
          <h2 style="color: #1c1917; margin: 0 0 4px 0; font-size: 20px;">Service Expiry Report</h2>
          <p style="color: #78716c; margin: 0 0 20px 0; font-size: 14px;">
            ${expiredCount > 0 ? `${expiredCount} expired, ` : ""}${warningCount} expiring soon
          </p>
          <table style="border-collapse: collapse; width: 100%; font-size: 13px;">
            <thead>
              <tr style="background: #f5f5f4;">
                <th style="padding: 8px 12px; border: 1px solid #e7e5e4; text-align: left; font-weight: 600;">Service</th>
                <th style="padding: 8px 12px; border: 1px solid #e7e5e4; text-align: left; font-weight: 600;">Type</th>
                <th style="padding: 8px 12px; border: 1px solid #e7e5e4; text-align: left; font-weight: 600;">Expiry</th>
                <th style="padding: 8px 12px; border: 1px solid #e7e5e4; text-align: left; font-weight: 600;">Left</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
          <p style="margin-top: 20px; color: #78716c; font-size: 13px;">
            Please review and renew these services as needed.
          </p>
          <hr style="border: none; border-top: 1px solid #e7e5e4; margin: 20px 0;" />
          <p style="color: #a8a29e; font-size: 12px; margin: 0;">— Deployment Monitor</p>
        </div>
      `,
    });
    return { success: true };
  } catch (err) {
    console.error("Failed to send digest email:", err);
    return { success: false, error: err };
  }
}
