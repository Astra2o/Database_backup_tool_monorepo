import nodemailer from "nodemailer";
import { getBackupSettings } from "@/lib/queries/settings";
import { getAllUsers } from "@/lib/queries/users";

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

async function getBackupAlertRecipients(): Promise<string[]> {
  const settings = await getBackupSettings();
  if (settings.backup_alert_recipients) {
    return settings.backup_alert_recipients.split(",").map((s) => s.trim()).filter(Boolean);
  }
  const users = await getAllUsers();
  return users.filter((u) => u.is_active && u.role === "admin").map((u) => u.email);
}

export async function sendJobFailureEmail(params: {
  serverName: string;
  jobId: string;
  error: string;
}) {
  const settings = await getBackupSettings();
  if (!settings.backup_alert_on_job_failure) return { skipped: true };

  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
    console.log(`[Backup Email Skipped] Job failure: ${params.serverName}`);
    return { success: true, skipped: true };
  }

  const recipients = await getBackupAlertRecipients();
  if (recipients.length === 0) return { skipped: true };

  try {
    const transporter = getTransporter();
    await transporter.sendMail({
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to: recipients.join(", "),
      subject: `🚨 Backup Failed: ${params.serverName}`,
      html: `
        <div style="font-family: 'Plus Jakarta Sans', sans-serif; max-width: 600px; margin: 0 auto; padding: 24px;">
          <div style="background: #fef2f2; border: 1px solid #fecaca; border-radius: 8px; padding: 20px; margin-bottom: 20px;">
            <h2 style="color: #dc2626; margin: 0 0 8px 0; font-size: 18px;">Backup Job Failed</h2>
            <p style="color: #57534e; margin: 0; font-size: 14px;">A backup job has failed and needs attention.</p>
          </div>
          <table style="border-collapse: collapse; width: 100%; font-size: 14px;">
            <tr><td style="padding: 10px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4; width: 140px;">Server</td><td style="padding: 10px 12px; border: 1px solid #e7e5e4;">${params.serverName}</td></tr>
            <tr><td style="padding: 10px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4;">Job ID</td><td style="padding: 10px 12px; border: 1px solid #e7e5e4;">${params.jobId}</td></tr>
            <tr><td style="padding: 10px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4;">Error</td><td style="padding: 10px 12px; border: 1px solid #e7e5e4; color: #dc2626;">${params.error}</td></tr>
          </table>
          <hr style="border: none; border-top: 1px solid #e7e5e4; margin: 20px 0;" />
          <p style="color: #a8a29e; font-size: 12px; margin: 0;">— Deployment Monitor — Backup System</p>
        </div>
      `,
    });
    return { success: true };
  } catch (err) {
    console.error("Failed to send backup failure email:", err);
    return { success: false, error: err };
  }
}

export async function sendPartialBackupEmail(params: {
  serverName: string;
  reason: string;
}) {
  const settings = await getBackupSettings();
  if (!settings.backup_alert_on_partial) return { skipped: true };

  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
    console.log(`[Backup Email Skipped] Partial backup: ${params.serverName}`);
    return { success: true, skipped: true };
  }

  const recipients = await getBackupAlertRecipients();
  if (recipients.length === 0) return { skipped: true };

  try {
    const transporter = getTransporter();
    await transporter.sendMail({
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to: recipients.join(", "),
      subject: `⚠ Partial Backup: ${params.serverName}`,
      html: `
        <div style="font-family: 'Plus Jakarta Sans', sans-serif; max-width: 600px; margin: 0 auto; padding: 24px;">
          <div style="background: #fffbeb; border: 1px solid #fde68a; border-radius: 8px; padding: 20px; margin-bottom: 20px;">
            <h2 style="color: #d97706; margin: 0 0 8px 0; font-size: 18px;">Partial Backup Completed</h2>
            <p style="color: #57534e; margin: 0; font-size: 14px;">Some databases failed to back up.</p>
          </div>
          <table style="border-collapse: collapse; width: 100%; font-size: 14px;">
            <tr><td style="padding: 10px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4; width: 140px;">Server</td><td style="padding: 10px 12px; border: 1px solid #e7e5e4;">${params.serverName}</td></tr>
            <tr><td style="padding: 10px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4;">Details</td><td style="padding: 10px 12px; border: 1px solid #e7e5e4; color: #d97706;">${params.reason}</td></tr>
          </table>
          <hr style="border: none; border-top: 1px solid #e7e5e4; margin: 20px 0;" />
          <p style="color: #a8a29e; font-size: 12px; margin: 0;">— Deployment Monitor — Backup System</p>
        </div>
      `,
    });
    return { success: true };
  } catch (err) {
    console.error("Failed to send partial backup email:", err);
    return { success: false, error: err };
  }
}

export async function sendDeliveryFailureEmail(params: {
  serverName: string;
  backupId: string;
}) {
  const settings = await getBackupSettings();
  if (!settings.backup_alert_on_delivery_failure) return { skipped: true };

  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
    console.log(`[Backup Email Skipped] Delivery failure: ${params.serverName}`);
    return { success: true, skipped: true };
  }

  const recipients = await getBackupAlertRecipients();
  if (recipients.length === 0) return { skipped: true };

  try {
    const transporter = getTransporter();
    await transporter.sendMail({
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to: recipients.join(", "),
      subject: `🚨 Backup Delivery Failed: ${params.serverName}`,
      html: `
        <div style="font-family: 'Plus Jakarta Sans', sans-serif; max-width: 600px; margin: 0 auto; padding: 24px;">
          <div style="background: #fef2f2; border: 1px solid #fecaca; border-radius: 8px; padding: 20px; margin-bottom: 20px;">
            <h2 style="color: #dc2626; margin: 0 0 8px 0; font-size: 18px;">Backup Delivery Failed</h2>
            <p style="color: #57534e; margin: 0; font-size: 14px;">All collector delivery attempts have been exhausted.</p>
          </div>
          <table style="border-collapse: collapse; width: 100%; font-size: 14px;">
            <tr><td style="padding: 10px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4; width: 140px;">Server</td><td style="padding: 10px 12px; border: 1px solid #e7e5e4;">${params.serverName}</td></tr>
            <tr><td style="padding: 10px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4;">Backup ID</td><td style="padding: 10px 12px; border: 1px solid #e7e5e4;">${params.backupId}</td></tr>
          </table>
          <hr style="border: none; border-top: 1px solid #e7e5e4; margin: 20px 0;" />
          <p style="color: #a8a29e; font-size: 12px; margin: 0;">— Deployment Monitor — Backup System</p>
        </div>
      `,
    });
    return { success: true };
  } catch (err) {
    console.error("Failed to send delivery failure email:", err);
    return { success: false, error: err };
  }
}

/**
 * Connector Phase 1 — "awaiting second connector" warning email.
 * Fires when a backup has been in `distributing` longer than
 * `backup_alert_on_under_distributed_after_hours` (default 24h)
 * without reaching `required_download_count`.
 *
 * The cron caller (`alert-under-distributed.ts`) is responsible for
 * setting `alert_email_sent=1` so this isn't sent more than once
 * per backup.
 */
export async function sendUnderDistributedAlertEmail(params: {
  backups: {
    serverName: string;
    backupId: string;
    downloadCount: number;
    requiredDownloadCount: number;
    ageHours: number;
  }[];
}) {
  const settings = await getBackupSettings();
  if (!settings.backup_alert_on_delivery_failure) return { skipped: true };

  const { backups } = params;
  if (backups.length === 0) return { skipped: true };

  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
    console.log(
      `[Backup Email Skipped] Under-distributed digest: ${backups.length} backup(s)`
    );
    return { success: true, skipped: true };
  }

  const recipients = await getBackupAlertRecipients();
  if (recipients.length === 0) return { skipped: true };

  const rows = backups
    .map(
      (b) =>
        `<tr>
          <td style="padding: 8px 12px; border: 1px solid #e7e5e4;">${b.serverName}</td>
          <td style="padding: 8px 12px; border: 1px solid #e7e5e4; font-family: monospace; font-size: 12px;">${b.backupId}</td>
          <td style="padding: 8px 12px; border: 1px solid #e7e5e4; text-align: center; color: #d97706;">${b.downloadCount} / ${b.requiredDownloadCount}</td>
          <td style="padding: 8px 12px; border: 1px solid #e7e5e4; text-align: right;">${Math.round(b.ageHours)} h</td>
        </tr>`
    )
    .join("");

  const count = backups.length;

  try {
    const transporter = getTransporter();
    await transporter.sendMail({
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to: recipients.join(", "),
      subject: `⚠ ${count} Backup${count > 1 ? "s" : ""} Awaiting Connector`,
      html: `
        <div style="font-family: 'Plus Jakarta Sans', sans-serif; max-width: 680px; margin: 0 auto; padding: 24px;">
          <div style="background: #fffbeb; border: 1px solid #fde68a; border-radius: 8px; padding: 20px; margin-bottom: 20px;">
            <h2 style="color: #d97706; margin: 0 0 8px 0; font-size: 18px;">${count} Backup${count > 1 ? "s" : ""} Under-Distributed</h2>
            <p style="color: #57534e; margin: 0; font-size: 14px;">The following backups are still waiting for enough connector copies (e.g. an office PC was off over the weekend).</p>
          </div>
          <table style="border-collapse: collapse; width: 100%; font-size: 14px;">
            <thead>
              <tr style="background: #f5f5f4;">
                <th style="padding: 8px 12px; border: 1px solid #e7e5e4; text-align: left;">Server</th>
                <th style="padding: 8px 12px; border: 1px solid #e7e5e4; text-align: left;">Backup ID</th>
                <th style="padding: 8px 12px; border: 1px solid #e7e5e4; text-align: center;">Copies</th>
                <th style="padding: 8px 12px; border: 1px solid #e7e5e4; text-align: right;">Age</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
          <p style="color: #57534e; font-size: 13px; margin-top: 16px;">
            Please bring another office connector online or temporarily lower
            <code>backup_min_collector_downloads_to_delete</code> if this is expected.
          </p>
          <hr style="border: none; border-top: 1px solid #e7e5e4; margin: 20px 0;" />
          <p style="color: #a8a29e; font-size: 12px; margin: 0;">— Deployment Monitor — Backup System</p>
        </div>
      `,
    });
    return { success: true };
  } catch (err) {
    console.error("Failed to send under-distributed alert email:", err);
    return { success: false, error: err };
  }
}

/**
 * Connector Phase 1 — final "expired with partial distribution" email.
 * Fires when the cleanup cron deletes a backup that had ≥1 confirmed
 * copy but never reached the threshold.
 */
export async function sendExpiredPartialDistributionEmail(params: {
  serverName: string;
  backupId: string;
  downloadCount: number;
  requiredDownloadCount: number;
}) {
  const settings = await getBackupSettings();
  if (!settings.backup_alert_on_delivery_failure) return { skipped: true };

  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
    console.log(
      `[Backup Email Skipped] Expired partial: ${params.serverName} (${params.downloadCount}/${params.requiredDownloadCount})`
    );
    return { success: true, skipped: true };
  }

  const recipients = await getBackupAlertRecipients();
  if (recipients.length === 0) return { skipped: true };

  try {
    const transporter = getTransporter();
    await transporter.sendMail({
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to: recipients.join(", "),
      subject: `🚨 Backup Expired (Partial): ${params.serverName}`,
      html: `
        <div style="font-family: 'Plus Jakarta Sans', sans-serif; max-width: 600px; margin: 0 auto; padding: 24px;">
          <div style="background: #fef2f2; border: 1px solid #fecaca; border-radius: 8px; padding: 20px; margin-bottom: 20px;">
            <h2 style="color: #dc2626; margin: 0 0 8px 0; font-size: 18px;">Backup Expired With Partial Distribution</h2>
            <p style="color: #57534e; margin: 0; font-size: 14px;">A backup reached its TTL with fewer confirmed copies than required.</p>
          </div>
          <table style="border-collapse: collapse; width: 100%; font-size: 14px;">
            <tr><td style="padding: 10px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4; width: 200px;">Server</td><td style="padding: 10px 12px; border: 1px solid #e7e5e4;">${params.serverName}</td></tr>
            <tr><td style="padding: 10px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4;">Backup ID</td><td style="padding: 10px 12px; border: 1px solid #e7e5e4;">${params.backupId}</td></tr>
            <tr><td style="padding: 10px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4;">Confirmed copies</td><td style="padding: 10px 12px; border: 1px solid #e7e5e4; color: #dc2626;">${params.downloadCount} / ${params.requiredDownloadCount}</td></tr>
          </table>
          <p style="color: #57534e; font-size: 13px; margin-top: 16px;">
            The temp file has been deleted. ${params.downloadCount > 0 ? "Existing connector copies remain valid." : "No connector copies exist — this backup is lost."}
          </p>
          <hr style="border: none; border-top: 1px solid #e7e5e4; margin: 20px 0;" />
          <p style="color: #a8a29e; font-size: 12px; margin: 0;">— Deployment Monitor — Backup System</p>
        </div>
      `,
    });
    return { success: true };
  } catch (err) {
    console.error("Failed to send expired-partial email:", err);
    return { success: false, error: err };
  }
}

/**
 * End-of-day "all jobs completed" summary.
 *
 * Fires once per UTC day (idempotent via
 * `backup_reports.completion_email_sent`) and is independent of the
 * 5 PM daily-report digest:
 *
 *   - Daily report (`sendDailyReportEmail`) — fixed time, aggregates
 *     bytes/duration. Goes out even if jobs are still running.
 *   - Completion summary (this) — fires the moment today's last
 *     active job leaves the pipeline, *or* at a fallback HH:MM if the
 *     auto-detect never trips. Focus is operator triage: what
 *     failed, who manually fired, were the scheduled ones healthy.
 *
 * Both emails go to the same `getBackupAlertRecipients()` list — the
 * Settings → Backup Alerts → "Alert Recipients" textarea is the single
 * source of truth for every DB-backup notification.
 */
export async function sendCompletionSummaryEmail(params: {
  reportDate: string;
  totalJobs: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  scheduledTotal: number;
  scheduledFailed: number;
  manualTotal: number;
  manualFailed: number;
  failedServers: { serverName: string; triggeredBy: string; error: string }[];
  trigger: "auto" | "fallback";
}) {
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
    console.log(
      `[Backup Email Skipped] Completion summary: ${params.reportDate} (${params.succeeded}/${params.totalJobs})`
    );
    return { success: true, skipped: true };
  }

  const recipients = await getBackupAlertRecipients();
  if (recipients.length === 0) return { skipped: true };

  const failureRows = params.failedServers
    .map(
      (f) =>
        `<tr><td style="padding: 6px 12px; border: 1px solid #e7e5e4;">${f.serverName}</td><td style="padding: 6px 12px; border: 1px solid #e7e5e4;"><code style="font-size: 11px;">${f.triggeredBy}</code></td><td style="padding: 6px 12px; border: 1px solid #e7e5e4; color: #dc2626;">${f.error}</td></tr>`
    )
    .join("");

  const heroColor = params.failed > 0 ? "#dc2626" : "#16a34a";
  const heroBg = params.failed > 0 ? "#fef2f2" : "#f0fdf4";
  const heroBorder = params.failed > 0 ? "#fecaca" : "#bbf7d0";
  const heroTitle =
    params.failed > 0
      ? `Backup Run Complete — ${params.failed} Failed`
      : "Backup Run Complete — All Clear";
  const subjectPrefix = params.failed > 0 ? "❌" : "✅";
  const triggerNote =
    params.trigger === "fallback"
      ? "Sent at the configured fallback time — some jobs may still be in flight (check dashboard)."
      : "Sent automatically once the last active job left the pipeline.";

  try {
    const transporter = getTransporter();
    await transporter.sendMail({
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to: recipients.join(", "),
      subject: `${subjectPrefix} Backup Summary — ${params.reportDate} (${params.succeeded}/${params.totalJobs} ok)`,
      html: `
        <div style="font-family: 'Plus Jakarta Sans', sans-serif; max-width: 640px; margin: 0 auto; padding: 24px;">
          <div style="background: ${heroBg}; border: 1px solid ${heroBorder}; border-radius: 8px; padding: 20px; margin-bottom: 20px;">
            <h2 style="color: ${heroColor}; margin: 0 0 8px 0; font-size: 18px;">${heroTitle}</h2>
            <p style="color: #57534e; margin: 0; font-size: 13px;">${params.reportDate} — ${triggerNote}</p>
          </div>

          <h3 style="color: #1c1917; font-size: 15px; margin: 16px 0 8px;">Run Totals</h3>
          <table style="border-collapse: collapse; width: 100%; font-size: 14px;">
            <tr><td style="padding: 8px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4; width: 180px;">Total Jobs</td><td style="padding: 8px 12px; border: 1px solid #e7e5e4;">${params.totalJobs}</td></tr>
            <tr><td style="padding: 8px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4;">Succeeded</td><td style="padding: 8px 12px; border: 1px solid #e7e5e4; color: #16a34a;">${params.succeeded}</td></tr>
            <tr><td style="padding: 8px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4;">Failed</td><td style="padding: 8px 12px; border: 1px solid #e7e5e4; color: #dc2626;">${params.failed}</td></tr>
            <tr><td style="padding: 8px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4;">Cancelled</td><td style="padding: 8px 12px; border: 1px solid #e7e5e4; color: #78716c;">${params.cancelled}</td></tr>
          </table>

          <h3 style="color: #1c1917; font-size: 15px; margin: 20px 0 8px;">By Trigger</h3>
          <table style="border-collapse: collapse; width: 100%; font-size: 14px;">
            <thead>
              <tr style="background: #f5f5f4;">
                <th style="padding: 6px 12px; border: 1px solid #e7e5e4; text-align: left;">Source</th>
                <th style="padding: 6px 12px; border: 1px solid #e7e5e4; text-align: right;">Total</th>
                <th style="padding: 6px 12px; border: 1px solid #e7e5e4; text-align: right;">Failed</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td style="padding: 6px 12px; border: 1px solid #e7e5e4;">Scheduled</td>
                <td style="padding: 6px 12px; border: 1px solid #e7e5e4; text-align: right;">${params.scheduledTotal}</td>
                <td style="padding: 6px 12px; border: 1px solid #e7e5e4; text-align: right; color: ${params.scheduledFailed > 0 ? "#dc2626" : "#78716c"};">${params.scheduledFailed}</td>
              </tr>
              <tr>
                <td style="padding: 6px 12px; border: 1px solid #e7e5e4;">Manual</td>
                <td style="padding: 6px 12px; border: 1px solid #e7e5e4; text-align: right;">${params.manualTotal}</td>
                <td style="padding: 6px 12px; border: 1px solid #e7e5e4; text-align: right; color: ${params.manualFailed > 0 ? "#dc2626" : "#78716c"};">${params.manualFailed}</td>
              </tr>
            </tbody>
          </table>

          ${
            failureRows
              ? `<h3 style="color: #dc2626; font-size: 15px; margin: 20px 0 8px;">Failed Servers (${params.failedServers.length})</h3>
                 <table style="border-collapse: collapse; width: 100%; font-size: 13px;">
                   <thead>
                     <tr style="background: #f5f5f4;">
                       <th style="padding: 6px 12px; border: 1px solid #e7e5e4; text-align: left;">Server</th>
                       <th style="padding: 6px 12px; border: 1px solid #e7e5e4; text-align: left;">Trigger</th>
                       <th style="padding: 6px 12px; border: 1px solid #e7e5e4; text-align: left;">Error</th>
                     </tr>
                   </thead>
                   <tbody>${failureRows}</tbody>
                 </table>`
              : `<p style="color: #16a34a; font-size: 14px; margin: 20px 0 8px;">No failed servers today — pipeline is healthy.</p>`
          }

          <hr style="border: none; border-top: 1px solid #e7e5e4; margin: 20px 0;" />
          <p style="color: #a8a29e; font-size: 12px; margin: 0;">— Deployment Monitor — Backup System</p>
        </div>
      `,
    });
    return { success: true };
  } catch (err) {
    console.error("Failed to send completion summary email:", err);
    return { success: false, error: err };
  }
}

export async function sendDailyReportEmail(params: {
  reportDate: string;
  totalServers: number;
  succeeded: number;
  partial: number;
  failedJobs: number;
  deliveryFailed: number;
  manualCount: number;
  totalSizeBytes: number;
  slowestServer?: string;
  slowestDuration?: number;
  failures: { serverName: string; error: string }[];
  partials: { serverName: string; reason: string }[];
}) {
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
    console.log(`[Backup Email Skipped] Daily report: ${params.reportDate}`);
    return { success: true, skipped: true };
  }

  const recipients = await getBackupAlertRecipients();
  if (recipients.length === 0) return { skipped: true };

  const sizeGB = (params.totalSizeBytes / (1024 * 1024 * 1024)).toFixed(1);

  const failureRows = params.failures
    .map((f) => `<tr><td style="padding: 6px 12px; border: 1px solid #e7e5e4;">${f.serverName}</td><td style="padding: 6px 12px; border: 1px solid #e7e5e4; color: #dc2626;">${f.error}</td></tr>`)
    .join("");

  const partialRows = params.partials
    .map((p) => `<tr><td style="padding: 6px 12px; border: 1px solid #e7e5e4;">${p.serverName}</td><td style="padding: 6px 12px; border: 1px solid #e7e5e4; color: #d97706;">${p.reason}</td></tr>`)
    .join("");

  try {
    const transporter = getTransporter();
    await transporter.sendMail({
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to: recipients.join(", "),
      subject: `📊 Backup Report — ${params.reportDate}`,
      html: `
        <div style="font-family: 'Plus Jakarta Sans', sans-serif; max-width: 640px; margin: 0 auto; padding: 24px;">
          <h2 style="color: #1c1917; margin: 0 0 4px 0; font-size: 20px;">Backup Report — ${params.reportDate}</h2>
          <table style="border-collapse: collapse; width: 100%; font-size: 14px; margin: 16px 0;">
            <tr><td style="padding: 8px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4;">Total Servers</td><td style="padding: 8px 12px; border: 1px solid #e7e5e4;">${params.totalServers}</td></tr>
            <tr><td style="padding: 8px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4;">Succeeded</td><td style="padding: 8px 12px; border: 1px solid #e7e5e4; color: #16a34a;">${params.succeeded}</td></tr>
            <tr><td style="padding: 8px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4;">Partial</td><td style="padding: 8px 12px; border: 1px solid #e7e5e4; color: #d97706;">${params.partial}</td></tr>
            <tr><td style="padding: 8px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4;">Failed</td><td style="padding: 8px 12px; border: 1px solid #e7e5e4; color: #dc2626;">${params.failedJobs}</td></tr>
            <tr><td style="padding: 8px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4;">Delivery Failed</td><td style="padding: 8px 12px; border: 1px solid #e7e5e4; color: #dc2626;">${params.deliveryFailed}</td></tr>
            <tr><td style="padding: 8px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4;">Manual</td><td style="padding: 8px 12px; border: 1px solid #e7e5e4;">${params.manualCount}</td></tr>
            <tr><td style="padding: 8px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4;">Total Size</td><td style="padding: 8px 12px; border: 1px solid #e7e5e4;">${sizeGB} GB</td></tr>
            ${params.slowestServer ? `<tr><td style="padding: 8px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4;">Slowest</td><td style="padding: 8px 12px; border: 1px solid #e7e5e4;">${params.slowestServer} (${Math.round((params.slowestDuration || 0) / 60)} min)</td></tr>` : ""}
          </table>
          ${failureRows ? `<h3 style="color: #dc2626; font-size: 16px; margin: 16px 0 8px;">Failures</h3><table style="border-collapse: collapse; width: 100%; font-size: 13px;"><thead><tr style="background: #f5f5f4;"><th style="padding: 6px 12px; border: 1px solid #e7e5e4; text-align: left;">Server</th><th style="padding: 6px 12px; border: 1px solid #e7e5e4; text-align: left;">Error</th></tr></thead><tbody>${failureRows}</tbody></table>` : ""}
          ${partialRows ? `<h3 style="color: #d97706; font-size: 16px; margin: 16px 0 8px;">Partial Backups</h3><table style="border-collapse: collapse; width: 100%; font-size: 13px;"><thead><tr style="background: #f5f5f4;"><th style="padding: 6px 12px; border: 1px solid #e7e5e4; text-align: left;">Server</th><th style="padding: 6px 12px; border: 1px solid #e7e5e4; text-align: left;">Details</th></tr></thead><tbody>${partialRows}</tbody></table>` : ""}
          <hr style="border: none; border-top: 1px solid #e7e5e4; margin: 20px 0;" />
          <p style="color: #a8a29e; font-size: 12px; margin: 0;">— Deployment Monitor — Backup System</p>
        </div>
      `,
    });
    return { success: true };
  } catch (err) {
    console.error("Failed to send daily report email:", err);
    return { success: false, error: err };
  }
}

export async function sendPrimaryConnectorOfflineEmail(params: {
  machineName: string;
  offlineMinutes: number;
  lastHeartbeatAt: string | null;
}) {
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
    console.log(
      `[Backup Email Skipped] Primary connector offline: ${params.machineName} (${params.offlineMinutes} min)`
    );
    return { success: true, skipped: true };
  }

  const recipients = await getBackupAlertRecipients();
  if (recipients.length === 0) return { skipped: true };

  const lastHeartbeatDisplay = params.lastHeartbeatAt
    ? new Date(params.lastHeartbeatAt).toUTCString()
    : "Never";

  const severityColor =
    params.offlineMinutes >= 60
      ? "#dc2626"
      : params.offlineMinutes >= 30
        ? "#d97706"
        : "#ca8a04";

  try {
    const transporter = getTransporter();
    await transporter.sendMail({
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to: recipients.join(", "),
      subject: `⚠️ Primary Connector Offline — ${params.offlineMinutes} min (${params.machineName})`,
      html: `
        <div style="font-family: 'Plus Jakarta Sans', sans-serif; max-width: 600px; margin: 0 auto; padding: 24px;">
          <div style="background: #fef2f2; border: 1px solid #fecaca; border-radius: 8px; padding: 20px; margin-bottom: 20px;">
            <h2 style="color: ${severityColor}; margin: 0 0 8px 0; font-size: 18px;">Primary Connector Offline</h2>
            <p style="color: #57534e; margin: 0; font-size: 14px;">The primary office connector has been offline for at least <strong>${params.offlineMinutes} minutes</strong>.</p>
          </div>
          <table style="border-collapse: collapse; width: 100%; font-size: 14px;">
            <tr><td style="padding: 10px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4; width: 160px;">Connector</td><td style="padding: 10px 12px; border: 1px solid #e7e5e4;">${params.machineName} (Primary)</td></tr>
            <tr><td style="padding: 10px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4;">Offline For</td><td style="padding: 10px 12px; border: 1px solid #e7e5e4; color: ${severityColor};">${params.offlineMinutes}+ minutes</td></tr>
            <tr><td style="padding: 10px 12px; border: 1px solid #e7e5e4; font-weight: 600; background: #f5f5f4;">Last Heartbeat</td><td style="padding: 10px 12px; border: 1px solid #e7e5e4;">${lastHeartbeatDisplay}</td></tr>
          </table>
          <p style="color: #57534e; font-size: 13px; margin: 16px 0 0;">Please check the primary connector PC and ensure the connector application is running. Fallback connectors may still receive backups if they are online.</p>
          <hr style="border: none; border-top: 1px solid #e7e5e4; margin: 20px 0;" />
          <p style="color: #a8a29e; font-size: 12px; margin: 0;">— Deployment Monitor — Backup System</p>
        </div>
      `,
    });
    return { success: true };
  } catch (err) {
    console.error("Failed to send primary connector offline email:", err);
    return { success: false, error: err };
  }
}
