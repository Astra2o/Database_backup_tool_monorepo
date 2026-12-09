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

export async function sendDownAlert({
  to,
  siteUrl,
  keyword,
  reason,
}: {
  to: string[];
  siteUrl: string;
  keyword: string;
  reason: string;
}) {
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS || to.length === 0) {
    console.log(`[Monitor Email Skipped] ${siteUrl} is DOWN: ${reason}`);
    return { success: true, skipped: true };
  }

  try {
    const transporter = getTransporter();
    await transporter.sendMail({
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to: to.join(", "),
      subject: `🚨 DOWN: ${siteUrl}`,
      html: `
        <div style="font-family: 'Plus Jakarta Sans', sans-serif; max-width: 600px; margin: 0 auto; padding: 24px;">
          <div style="background: #fef2f2; border: 1px solid #fecaca; border-radius: 8px; padding: 20px; margin-bottom: 20px;">
            <h2 style="color: #dc2626; margin: 0 0 4px 0; font-size: 18px;">Site is DOWN</h2>
            <p style="color: #57534e; margin: 0; font-size: 14px;">Immediate attention required</p>
          </div>
          <table style="border-collapse: collapse; width: 100%; font-size: 14px;">
            <tr>
              <td style="padding: 10px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4; width: 120px;">URL</td>
              <td style="padding: 10px 12px; border: 1px solid #e7e5e4;"><a href="${siteUrl}" style="color: #0d9488;">${siteUrl}</a></td>
            </tr>
            <tr>
              <td style="padding: 10px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4;">Keyword</td>
              <td style="padding: 10px 12px; border: 1px solid #e7e5e4;"><code>${keyword}</code></td>
            </tr>
            <tr>
              <td style="padding: 10px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4;">Issue</td>
              <td style="padding: 10px 12px; border: 1px solid #e7e5e4; color: #dc2626;">${reason}</td>
            </tr>
            <tr>
              <td style="padding: 10px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4;">Time</td>
              <td style="padding: 10px 12px; border: 1px solid #e7e5e4;">${new Date().toLocaleString()}</td>
            </tr>
          </table>
          <hr style="border: none; border-top: 1px solid #e7e5e4; margin: 20px 0;" />
          <p style="color: #a8a29e; font-size: 12px; margin: 0;">— Deployment Monitor (Site Monitoring)</p>
        </div>
      `,
    });
    return { success: true };
  } catch (err) {
    console.error("Failed to send down alert:", err);
    return { success: false, error: err };
  }
}

export async function sendRecoveryAlert({
  to,
  siteUrl,
}: {
  to: string[];
  siteUrl: string;
}) {
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS || to.length === 0) {
    console.log(`[Monitor Email Skipped] ${siteUrl} RECOVERED`);
    return { success: true, skipped: true };
  }

  try {
    const transporter = getTransporter();
    await transporter.sendMail({
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to: to.join(", "),
      subject: `✅ RECOVERED: ${siteUrl}`,
      html: `
        <div style="font-family: 'Plus Jakarta Sans', sans-serif; max-width: 600px; margin: 0 auto; padding: 24px;">
          <div style="background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 8px; padding: 20px; margin-bottom: 20px;">
            <h2 style="color: #16a34a; margin: 0 0 4px 0; font-size: 18px;">Site Recovered</h2>
            <p style="color: #57534e; margin: 0; font-size: 14px;">The site is back online</p>
          </div>
          <table style="border-collapse: collapse; width: 100%; font-size: 14px;">
            <tr>
              <td style="padding: 10px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4; width: 120px;">URL</td>
              <td style="padding: 10px 12px; border: 1px solid #e7e5e4;"><a href="${siteUrl}" style="color: #0d9488;">${siteUrl}</a></td>
            </tr>
            <tr>
              <td style="padding: 10px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4;">Status</td>
              <td style="padding: 10px 12px; border: 1px solid #e7e5e4; color: #16a34a; font-weight: 600;">Online — keyword found</td>
            </tr>
            <tr>
              <td style="padding: 10px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4;">Time</td>
              <td style="padding: 10px 12px; border: 1px solid #e7e5e4;">${new Date().toLocaleString()}</td>
            </tr>
          </table>
          <hr style="border: none; border-top: 1px solid #e7e5e4; margin: 20px 0;" />
          <p style="color: #a8a29e; font-size: 12px; margin: 0;">— Deployment Monitor (Site Monitoring)</p>
        </div>
      `,
    });
    return { success: true };
  } catch (err) {
    console.error("Failed to send recovery alert:", err);
    return { success: false, error: err };
  }
}
