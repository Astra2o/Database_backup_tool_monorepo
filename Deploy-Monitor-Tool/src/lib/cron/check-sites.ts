import {
  getActiveMonitoredSites,
  updateSiteCheckResult,
  createMonitorAlert,
  getAllMonitorEmails,
} from "@/lib/queries/monitoring";
import { getSetting } from "@/lib/queries/settings";
import { sendDownAlert, sendRecoveryAlert } from "@/lib/monitor-email";

const CONCURRENT_CHECKS = 10;

async function checkSingleSite(
  site: {
    id: number;
    url: string;
    keyword: string;
    is_down: boolean;
    consecutive_failures: number;
    consecutive_successes: number;
  },
  emailList: string[],
  failureThreshold: number
) {
  const startTime = Date.now();

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);

    const response = await fetch(site.url, {
      signal: controller.signal,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      },
    });
    clearTimeout(timeout);

    const responseTime = Date.now() - startTime;
    const html = await response.text();
    const keywordFound = html.includes(site.keyword);

    if (keywordFound) {
      const newSuccesses = site.consecutive_successes + 1;

      if (site.is_down && newSuccesses >= failureThreshold) {
        await updateSiteCheckResult(site.id, {
          is_down: false,
          consecutive_failures: 0,
          consecutive_successes: newSuccesses,
          last_response_time: responseTime,
        });

        const emailResult = await sendRecoveryAlert({
          to: emailList,
          siteUrl: site.url,
        });

        await createMonitorAlert({
          site_id: site.id,
          type: "recovery",
          message: `Site recovered after ${site.consecutive_failures} failed checks`,
          email_sent: emailResult.success && !emailResult.skipped,
        });

        return { url: site.url, status: "recovered" as const };
      }

      await updateSiteCheckResult(site.id, {
        is_down: site.is_down && newSuccesses < failureThreshold,
        consecutive_failures: 0,
        consecutive_successes: newSuccesses,
        last_response_time: responseTime,
      });

      return { url: site.url, status: "up" as const };
    } else {
      const newFailures = site.consecutive_failures + 1;
      const shouldMarkDown = newFailures >= failureThreshold;

      await updateSiteCheckResult(site.id, {
        is_down: shouldMarkDown || site.is_down,
        consecutive_failures: newFailures,
        consecutive_successes: 0,
        last_response_time: responseTime,
      });

      if (newFailures === failureThreshold) {
        const reason = `Keyword "${site.keyword}" not found after ${newFailures} consecutive checks`;

        const emailResult = await sendDownAlert({
          to: emailList,
          siteUrl: site.url,
          keyword: site.keyword,
          reason,
        });

        await createMonitorAlert({
          site_id: site.id,
          type: "down",
          message: reason,
          email_sent: emailResult.success && !emailResult.skipped,
        });

        return { url: site.url, status: "down_alert_sent" as const };
      }

      return { url: site.url, status: "keyword_missing" as const, failures: newFailures };
    }
  } catch (err) {
    const responseTime = Date.now() - startTime;
    const newFailures = site.consecutive_failures + 1;
    const shouldMarkDown = newFailures >= failureThreshold;
    const errorMsg = err instanceof Error ? err.message : "Unknown error";

    await updateSiteCheckResult(site.id, {
      is_down: shouldMarkDown || site.is_down,
      consecutive_failures: newFailures,
      consecutive_successes: 0,
      last_response_time: responseTime,
    });

    if (newFailures === failureThreshold) {
      const reason = `Site unreachable after ${newFailures} consecutive checks: ${errorMsg}`;

      const emailResult = await sendDownAlert({
        to: emailList,
        siteUrl: site.url,
        keyword: site.keyword,
        reason,
      });

      await createMonitorAlert({
        site_id: site.id,
        type: "down",
        message: reason,
        email_sent: emailResult.success && !emailResult.skipped,
      });

      return { url: site.url, status: "down_alert_sent" as const, error: errorMsg };
    }

    return { url: site.url, status: "error" as const, failures: newFailures, error: errorMsg };
  }
}

export async function runSiteChecks() {
  const sites = await getActiveMonitoredSites();
  if (sites.length === 0) {
    return { success: true, message: "No active sites to check", total: 0 };
  }

  const emails = await getAllMonitorEmails();
  const emailList = emails.map((e) => e.email);

  const thresholdStr = await getSetting("monitor_failure_threshold");
  const failureThreshold = parseInt(thresholdStr || "2") || 2;

  const results: Awaited<ReturnType<typeof checkSingleSite>>[] = [];

  for (let i = 0; i < sites.length; i += CONCURRENT_CHECKS) {
    const batch = sites.slice(i, i + CONCURRENT_CHECKS);
    const batchResults = await Promise.all(
      batch.map((site) => checkSingleSite(site, emailList, failureThreshold))
    );
    results.push(...batchResults);
  }

  return {
    success: true,
    total: results.length,
    up: results.filter((r) => r.status === "up").length,
    down: results.filter((r) => r.status === "down_alert_sent").length,
    recovered: results.filter((r) => r.status === "recovered").length,
    errors: results.filter((r) => r.status === "error").length,
    results,
  };
}
