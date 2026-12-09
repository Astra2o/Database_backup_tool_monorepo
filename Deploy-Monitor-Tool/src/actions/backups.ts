"use server";

import { auth } from "@/lib/auth";
import {
  deleteBackup,
  updateBackupStatus,
} from "@/lib/queries/backups";
import {
  updateJobStatus,
  getJobDetailById,
  type JobDetail,
} from "@/lib/queries/backup-jobs";
import { deleteTempFile } from "@/lib/storage";
import { publishJobUpdate } from "@/lib/job-event-bus";
import { revalidatePath } from "next/cache";
import {
  getBackupDashboardData,
  isValidDashboardDate,
  ensureTodayReportFresh,
} from "@/lib/queries/backup-dashboard";
import { getLocalTodayDate } from "@/lib/local-day";

function serialiseDashboard(data: Awaited<ReturnType<typeof getBackupDashboardData>>) {
  return JSON.parse(JSON.stringify(data));
}

export async function fetchBackupDashboardAction(date: string) {
  const session = await auth();
  if (!session) return { error: "Unauthorized" };

  try {
    const today = getLocalTodayDate();
    const safeDate = isValidDashboardDate(date) ? date : today;
    if (safeDate === today) {
      await ensureTodayReportFresh();
    }
    const data = await getBackupDashboardData(safeDate);
    return { data: serialiseDashboard(data) };
  } catch (err) {
    console.error("fetchBackupDashboardAction error:", err);
    return { error: "Failed to load dashboard" };
  }
}

export async function refreshBackupDashboardAction(date: string) {
  const session = await auth();
  if (!session) return { error: "Unauthorized" };

  try {
    const today = getLocalTodayDate();
    const selectedDate = isValidDashboardDate(date) ? date : today;
    let reportRegenerated = false;

    if (selectedDate === today) {
      reportRegenerated = await ensureTodayReportFresh();
    }

    const data = await getBackupDashboardData(selectedDate);
    revalidatePath("/backup");
    return { data: serialiseDashboard(data), reportRegenerated };
  } catch (err) {
    console.error("refreshBackupDashboardAction error:", err);
    return { error: "Failed to refresh dashboard" };
  }
}

export async function deleteBackupAction(backupId: number, backupUuid: string) {
  const session = await auth();
  if (!session || session.user.role !== "admin") return { error: "Unauthorized" };

  try {
    await deleteTempFile(backupUuid);
    await deleteBackup(backupId);
    revalidatePath("/backup/backups");
    return { success: true };
  } catch {
    return { error: "Failed to delete backup" };
  }
}

export async function bulkDeleteBackupsAction(
  backups: { id: number; backupId: string }[]
) {
  const session = await auth();
  if (!session || session.user.role !== "admin") return { error: "Unauthorized" };

  try {
    for (const b of backups) {
      await deleteTempFile(b.backupId);
      await deleteBackup(b.id);
    }
    revalidatePath("/backup/backups");
    return { success: true, count: backups.length };
  } catch {
    return { error: "Failed to delete backups" };
  }
}

export async function reDispatchAction(backupId: number) {
  const session = await auth();
  if (!session || session.user.role !== "admin") return { error: "Unauthorized" };

  try {
    await updateBackupStatus(backupId, "available", {
      assigned_collector_id: null,
    });
    revalidatePath("/backup/backups");
    return { success: true };
  } catch {
    return { error: "Failed to re-dispatch backup" };
  }
}

export async function cancelJobAction(jobId: number) {
  const session = await auth();
  if (!session || session.user.role !== "admin") return { error: "Unauthorized" };

  try {
    await updateJobStatus(jobId, "cancelled");
    // Notify any open admin dashboards instantly — without this the
    // operator who just clicked Cancel waits up to a snapshot tick
    // for the status badge to flip.
    publishJobUpdate(jobId);
    revalidatePath("/backup/jobs");
    return { success: true };
  } catch {
    return { error: "Failed to cancel job" };
  }
}

export async function getJobDetailAction(
  jobId: number
): Promise<{ data: JobDetail } | { error: string }> {
  const session = await auth();
  if (!session) return { error: "Unauthorized" };

  try {
    const detail = await getJobDetailById(jobId);
    if (!detail) return { error: "Job not found" };
    // mysql2 returns Date objects + buffers — round-trip through JSON so the
    // client receives plain serialisable values (matches the existing
    // page.tsx pattern at the route level).
    return { data: JSON.parse(JSON.stringify(detail)) };
  } catch (err) {
    console.error("getJobDetailAction error:", err);
    return { error: "Failed to load job detail" };
  }
}
