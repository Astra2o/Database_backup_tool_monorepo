export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const SITE_CHECK_INTERVAL = parseInt(process.env.SITE_CHECK_INTERVAL_MS || "120000"); // 2 minutes
    const EXPIRY_CHECK_INTERVAL = parseInt(process.env.EXPIRY_CHECK_INTERVAL_MS || "86400000"); // 24 hours
    const BACKUP_SCHEDULER_TICK = parseInt(process.env.BACKUP_SCHEDULER_TICK_MS || "60000"); // 1 minute
    const BACKUP_DISPATCH_TICK = parseInt(process.env.BACKUP_DISPATCH_TICK_MS || "30000"); // 30 seconds (collector dispatch)
    const BACKUP_CLEANUP_TICK = parseInt(process.env.BACKUP_CLEANUP_TICK_MS || "600000"); // 10 minutes (stale upload cleanup)
    const BACKUP_REPORT_TICK = parseInt(process.env.BACKUP_REPORT_TICK_MS || "60000"); // 1 minute
    // End-of-day "all jobs done" summary — frequent because the
    // auto-detect path wants to fire within ~1min of the last
    // active job leaving the pipeline. Per-day idempotency is
    // enforced inside `runCompletionSummary` via a conditional
    // UPDATE lease on `backup_reports.completion_email_sent`, so
    // the same tick interval is safe regardless of run length.
    const COMPLETION_SUMMARY_TICK = parseInt(
      process.env.BACKUP_COMPLETION_SUMMARY_TICK_MS || "60000"
    ); // 1 minute
    const AGENT_DISPATCH_TICK = parseInt(process.env.AGENT_DISPATCH_TICK_MS || "60000"); // 1 minute (push backup jobs to agents)
    // Phase E — issue upload permits to local_ready jobs (sliding-window
    // cap of backup_upload_max_concurrent simultaneous chunk uploads).
    const UPLOAD_PERMIT_TICK = parseInt(process.env.UPLOAD_PERMIT_TICK_MS || "15000"); // 15 seconds
    // Phase F — reconcile rows stuck in `claimed` because the agent
    // finished its local work but every callback to Monitool failed
    // (deploy mid-flight, route rename, transient outage). Pulls
    // `GET /api/v1/jobs/:jobId/status` and applies the agent's answer.
    const JOB_RECONCILE_TICK = parseInt(process.env.JOB_RECONCILE_TICK_MS || "300000"); // 5 minutes
    // Connector Phase 1 — temp-file delete + TTL expiry (5 min) and
    // operator "awaiting second connector" warnings (30 min).
    const BACKUP_DISTRIBUTION_CLEANUP_TICK = parseInt(
      process.env.BACKUP_DISTRIBUTION_CLEANUP_TICK_MS || "300000"
    );
    const BACKUP_UNDER_DISTRIBUTED_ALERT_TICK = parseInt(
      process.env.BACKUP_UNDER_DISTRIBUTED_ALERT_TICK_MS || "1800000"
    );
    const PRIMARY_OFFLINE_ALERT_TICK = parseInt(
      process.env.BACKUP_PRIMARY_OFFLINE_ALERT_TICK_MS || "300000"
    ); // 5 minutes — primary connector offline escalation

    console.log(
      `[Scheduler] Starting — site checks every ${SITE_CHECK_INTERVAL / 1000}s, expiry checks every ${EXPIRY_CHECK_INTERVAL / 1000 / 60}min`
    );
    console.log(
      `[Scheduler] Backup — scheduler every ${BACKUP_SCHEDULER_TICK / 1000}s, collector dispatch every ${BACKUP_DISPATCH_TICK / 1000}s, stale-upload cleanup every ${BACKUP_CLEANUP_TICK / 1000}s, daily report tick every ${BACKUP_REPORT_TICK / 1000}s, completion summary tick every ${COMPLETION_SUMMARY_TICK / 1000}s`
    );
    console.log(
      `[Scheduler] Connector retention — distribution cleanup every ${BACKUP_DISTRIBUTION_CLEANUP_TICK / 1000 / 60}min, under-distributed alerts every ${BACKUP_UNDER_DISTRIBUTED_ALERT_TICK / 1000 / 60}min, primary-offline alerts every ${PRIMARY_OFFLINE_ALERT_TICK / 1000 / 60}min`
    );
    console.log(
      `[Scheduler] Agents — push dispatch every ${AGENT_DISPATCH_TICK / 1000}s (no periodic healthcheck; agent liveness inferred from dispatch + manual button)`
    );
    console.log(
      `[Scheduler] Phase E — upload-permit dispatcher every ${UPLOAD_PERMIT_TICK / 1000}s (sliding-window cap from backup_upload_max_concurrent setting)`
    );
    console.log(
      `[Scheduler] Phase F — stuck-job reconciler every ${JOB_RECONCILE_TICK / 1000 / 60}min (claimed rows >5min stale only; rescues missed /api/agent/backup-ready callbacks)`
    );

    const { runSiteChecks } = await import("@/lib/cron/check-sites");
    const { runExpiryChecks } = await import("@/lib/cron/check-expiry");
    const { runBackupScheduler } = await import("@/lib/cron/run-backup-scheduler");
    const { dispatchBackups } = await import("@/lib/cron/dispatch-backups");
    const { cleanupStaleUploads } = await import("@/lib/cron/cleanup-stale-uploads");
    const { runBackupDailyReport } = await import("@/lib/cron/run-backup-daily-report");
    const { runCompletionSummary } = await import(
      "@/lib/cron/run-completion-summary"
    );
    const { dispatchAgentJobs } = await import("@/lib/cron/dispatch-agent-jobs");
    const { dispatchUploadPermits } = await import(
      "@/lib/cron/dispatch-upload-permits"
    );
    const { reconcileInflightJobs } = await import(
      "@/lib/cron/reconcile-inflight-jobs"
    );
    const { cleanupFullyDistributedBackups } = await import(
      "@/lib/cron/cleanup-fully-distributed"
    );
    const { alertUnderDistributedBackups } = await import(
      "@/lib/cron/alert-under-distributed"
    );
    const { alertPrimaryConnectorOffline } = await import(
      "@/lib/cron/alert-primary-offline"
    );

    // Site monitoring — every 2 minutes (default)
    setInterval(async () => {
      try {
        const result = await runSiteChecks();
        if (result.total > 0) {
          console.log(
            `[Site Check] ${result.total} sites — ${result.up} up, ${result.down} down, ${result.recovered} recovered, ${result.errors} errors`
          );
        }
      } catch (err) {
        console.error("[Site Check] Failed:", err);
      }
    }, SITE_CHECK_INTERVAL);

    // Expiry checks — every 24 hours (default)
    setInterval(async () => {
      try {
        const result = await runExpiryChecks();
        console.log(
          `[Expiry Check] ${result.servicesChecked} services checked, ${result.notificationsCreated} notifications, ${result.emailsSent} emails sent`
        );
      } catch (err) {
        console.error("[Expiry Check] Failed:", err);
      }
    }, EXPIRY_CHECK_INTERVAL);

    // Backup scheduler — checks once per minute if it's time to create today's jobs
    setInterval(async () => {
      try {
        const now = new Date();
        const currentTime = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;

        // Only run at the configured schedule time (check with 1-minute tolerance)
        const { getBackupSettings } = await import("@/lib/queries/settings");
        const settings = await getBackupSettings();
        if (currentTime === settings.backup_schedule_time) {
          const result = await runBackupScheduler();
          if (!("skipped" in result)) {
            console.log(`[Backup Scheduler] Created ${result.created} jobs`);
          }
        }
      } catch (err) {
        console.error("[Backup Scheduler] Failed:", err);
      }
    }, BACKUP_SCHEDULER_TICK);

    // Collector dispatcher — pushes completed backups to online collectors
    setInterval(async () => {
      try {
        await dispatchBackups();
      } catch (err) {
        console.error("[Backup Dispatcher] Failed:", err);
      }
    }, BACKUP_DISPATCH_TICK);

    // Agent dispatcher — push pending backup jobs to their agents.
    // Respects per-job 3-attempt / 5-min cooldown; marks as failed
    // after the cap and fires alert email. The dispatch call itself
    // doubles as a liveness probe — no separate periodic /health poll.
    setInterval(async () => {
      try {
        await dispatchAgentJobs();
      } catch (err) {
        console.error("[Agent Dispatcher] Failed:", err);
      }
    }, AGENT_DISPATCH_TICK);

    // Phase E — upload-permit dispatcher. Decoupled from the
    // agent-trigger dispatcher above: that one just gets agents to
    // start dumping; this one gates the *upload* phase so chunk
    // streams from N agents don't all hit Monitool at once.
    setInterval(async () => {
      try {
        await dispatchUploadPermits();
      } catch (err) {
        console.error("[Upload Permit Dispatcher] Failed:", err);
      }
    }, UPLOAD_PERMIT_TICK);

    // Phase F — stuck-`claimed`-job reconciler. Only fires for rows
    // that have been `claimed` >5min without any progress reports;
    // pulls `GET /api/v1/jobs/:jobId/status` from the agent and
    // applies the answer (rescue → local_ready, fail on agent-side
    // fatal error, or refresh the freshness stamp). Narrow scope —
    // does NOT touch local_ready / uploading / completed / failed
    // rows, since those have dedicated owners. See
    // `docs/db-backup/agent-api.md` §D.
    setInterval(async () => {
      try {
        await reconcileInflightJobs();
      } catch (err) {
        console.error("[Reconcile Inflight] Failed:", err);
      }
    }, JOB_RECONCILE_TICK);

    // Stale upload cleanup — every 10 minutes
    setInterval(async () => {
      try {
        await cleanupStaleUploads();
      } catch (err) {
        console.error("[Stale Upload Cleanup] Failed:", err);
      }
    }, BACKUP_CLEANUP_TICK);

    // Connector Phase 1 — fully-distributed temp delete + TTL expiry
    setInterval(async () => {
      try {
        await cleanupFullyDistributedBackups();
      } catch (err) {
        console.error("[Distribution Cleanup] Failed:", err);
      }
    }, BACKUP_DISTRIBUTION_CLEANUP_TICK);

    // Connector Phase 1 — operator email when a backup sits in
    // `distributing` longer than the warning threshold (24h default).
    setInterval(async () => {
      try {
        await alertUnderDistributedBackups();
      } catch (err) {
        console.error("[Under-Distributed Alert] Failed:", err);
      }
    }, BACKUP_UNDER_DISTRIBUTED_ALERT_TICK);

    // Primary connector offline — 10 / 30 / 60 minute escalation emails.
    setInterval(async () => {
      try {
        const result = await alertPrimaryConnectorOffline();
        if ("alerted" in result && (result.alerted ?? 0) > 0 && "level" in result) {
          console.log(
            `[Primary Offline Alert] Sent level ${result.level}min email`
          );
        }
      } catch (err) {
        console.error("[Primary Offline Alert] Failed:", err);
      }
    }, PRIMARY_OFFLINE_ALERT_TICK);

    // End-of-day report refresh — re-aggregates today's row at the
    // configured time (default 23:59) so manual runs are included.
    setInterval(async () => {
      try {
        const now = new Date();
        const currentTime = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;

        const { getBackupSettings } = await import("@/lib/queries/settings");
        const settings = await getBackupSettings();
        if (currentTime === settings.backup_daily_report_time) {
          const result = await runBackupDailyReport();
          if (!("skipped" in result)) {
            console.log(`[Daily Report] EOD refresh for ${result.report_date}`);
          }
        }
      } catch (err) {
        console.error("[Daily Report] Failed:", err);
      }
    }, BACKUP_REPORT_TICK);

    // Completion summary — fires the moment today's last active job
    // leaves the pipeline (auto), or at the configured fallback time
    // if a stuck job is preventing the auto path from tripping. The
    // helper is per-day idempotent via a conditional UPDATE lease,
    // so this tick is safe to run alongside the daily-report tick.
    setInterval(async () => {
      try {
        const result = await runCompletionSummary();
        if ("sent" in result && result.sent) {
          console.log(
            `[Completion Summary] Sent (${result.trigger}) — ${result.succeeded}/${result.totalJobs} ok, ${result.failed} failed`
          );
        }
      } catch (err) {
        console.error("[Completion Summary] Failed:", err);
      }
    }, COMPLETION_SUMMARY_TICK);

    // Run existing checks immediately on startup (with a small delay to let DB pool initialize)
    setTimeout(async () => {
      try {
        const result = await runSiteChecks();
        console.log(
          `[Site Check] Initial run — ${result.total} sites checked`
        );
      } catch (err) {
        console.error("[Site Check] Initial run failed:", err);
      }

      try {
        const result = await runExpiryChecks();
        console.log(
          `[Expiry Check] Initial run — ${result.servicesChecked} services checked`
        );
      } catch (err) {
        console.error("[Expiry Check] Initial run failed:", err);
      }
    }, 5000);
  }
}
