/**
 * 3-tier backup retention — daily / weekly (Sunday) / yearly (monthly anchors).
 *
 * Pure function shared by Monitool admin preview and the Windows connector
 * app (see `docs/v2/connector-inventory-retention.md`).
 */

export type RetentionTier = "daily" | "weekly" | "yearly";

export interface RetentionPolicy {
  dailyDays: number;
  weeklySundays: number;
  yearlySlots: 12 | 24 | 36;
}

export interface BackupCandidate {
  /** Stable identifier — backup UUID or numeric id as string. */
  id: string;
  /** Backup creation instant (UTC). */
  createdAt: Date;
}

export interface RetainedBackup extends BackupCandidate {
  tier: RetentionTier;
}

export interface ComputeRetainedOptions {
  /** All backups for one server, sorted newest-first or any order. */
  backups: BackupCandidate[];
  policy: RetentionPolicy;
  /** Per-server daily override; null = use policy.dailyDays. */
  serverRetentionDaysOverride?: number | null;
  /** Reference "now" for deterministic tests. Defaults to `new Date()`. */
  now?: Date;
}

function clampDailyDays(days: number): number {
  return Math.min(30, Math.max(1, Math.floor(days) || 7));
}

function startOfUtcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

function addUtcDays(d: Date, days: number): Date {
  const out = new Date(d);
  out.setUTCDate(out.getUTCDate() + days);
  return out;
}

/** Nearest backup to `target` by absolute time distance. */
function pickNearest(
  candidates: BackupCandidate[],
  target: Date
): BackupCandidate | null {
  if (candidates.length === 0) return null;
  let best = candidates[0];
  let bestDist = Math.abs(best.createdAt.getTime() - target.getTime());
  for (let i = 1; i < candidates.length; i++) {
    const dist = Math.abs(candidates[i].createdAt.getTime() - target.getTime());
    if (dist < bestDist) {
      best = candidates[i];
      bestDist = dist;
    }
  }
  return best;
}

/** Backups whose UTC calendar day matches `targetDay`. */
function backupsOnUtcDay(
  backups: BackupCandidate[],
  targetDay: Date
): BackupCandidate[] {
  const y = targetDay.getUTCFullYear();
  const m = targetDay.getUTCMonth();
  const d = targetDay.getUTCDate();
  return backups.filter((b) => {
    const c = b.createdAt;
    return (
      c.getUTCFullYear() === y &&
      c.getUTCMonth() === m &&
      c.getUTCDate() === d
    );
  });
}

/**
 * Weekly tier: one backup per past Sunday (fallback Sat → Mon).
 * Skips Sundays whose backup is already in the daily set.
 */
function pickWeeklyBackups(
  backups: BackupCandidate[],
  dailyIds: Set<string>,
  weeklySundays: number,
  dailyCutoff: Date,
  now: Date
): RetainedBackup[] {
  const count = [4, 8, 12].includes(weeklySundays) ? weeklySundays : 4;
  const olderThanDaily = backups.filter(
    (b) => b.createdAt < dailyCutoff && !dailyIds.has(b.id)
  );
  const retained: RetainedBackup[] = [];
  const usedIds = new Set<string>();

  let cursor = startOfUtcDay(now);
  // Walk back to the most recent Sunday (or today if Sunday).
  const dow = cursor.getUTCDay();
  if (dow !== 0) {
    cursor = addUtcDays(cursor, -dow);
  }

  let sundaysFound = 0;
  while (sundaysFound < count) {
    const sunday = cursor;
    const saturday = addUtcDays(sunday, -1);
    const monday = addUtcDays(sunday, 1);

    let picked: BackupCandidate | null = null;

    const onSunday = backupsOnUtcDay(olderThanDaily, sunday).filter(
      (b) => !usedIds.has(b.id)
    );
    if (onSunday.length > 0) {
      picked = onSunday.sort(
        (a, b) => b.createdAt.getTime() - a.createdAt.getTime()
      )[0];
    } else {
      const onSat = backupsOnUtcDay(olderThanDaily, saturday).filter(
        (b) => !usedIds.has(b.id)
      );
      if (onSat.length > 0) {
        picked = onSat.sort(
          (a, b) => b.createdAt.getTime() - a.createdAt.getTime()
        )[0];
      } else {
        const onMon = backupsOnUtcDay(olderThanDaily, monday).filter(
          (b) => !usedIds.has(b.id)
        );
        if (onMon.length > 0) {
          picked = onMon.sort(
            (a, b) => b.createdAt.getTime() - a.createdAt.getTime()
          )[0];
        } else {
          // No Sunday/Sat/Mon backup — pick nearest to Sunday.
          picked = pickNearest(
            olderThanDaily.filter((b) => !usedIds.has(b.id)),
            sunday
          );
        }
      }
    }

    if (picked && !dailyIds.has(picked.id) && !usedIds.has(picked.id)) {
      retained.push({ ...picked, tier: "weekly" });
      usedIds.add(picked.id);
    }

    sundaysFound++;
    cursor = addUtcDays(cursor, -7);
  }

  return retained;
}

/** Build anchor dates for the yearly tier across the last 12 months. */
function yearlyAnchors(now: Date, slots: 12 | 24 | 36): Date[] {
  const anchors: Date[] = [];
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();

  for (let monthOffset = 0; monthOffset < 12; monthOffset++) {
    const month = m - monthOffset;
    const year = y + Math.floor(month / 12);
    const normalizedMonth = ((month % 12) + 12) % 12;
    const lastDay = new Date(Date.UTC(year, normalizedMonth + 1, 0)).getUTCDate();

    if (slots === 12) {
      anchors.push(new Date(Date.UTC(year, normalizedMonth, lastDay)));
    } else if (slots === 24) {
      anchors.push(new Date(Date.UTC(year, normalizedMonth, 15)));
      anchors.push(new Date(Date.UTC(year, normalizedMonth, lastDay)));
    } else {
      anchors.push(new Date(Date.UTC(year, normalizedMonth, 10)));
      anchors.push(new Date(Date.UTC(year, normalizedMonth, 20)));
      anchors.push(new Date(Date.UTC(year, normalizedMonth, lastDay)));
    }
  }

  return anchors;
}

function pickYearlyBackups(
  backups: BackupCandidate[],
  excludeIds: Set<string>,
  yearlySlots: 12 | 24 | 36,
  now: Date
): RetainedBackup[] {
  const slots = ([12, 24, 36] as const).includes(yearlySlots)
    ? yearlySlots
    : 12;
  const anchors = yearlyAnchors(now, slots);
  const eligible = backups.filter((b) => !excludeIds.has(b.id));
  const retained: RetainedBackup[] = [];
  const usedIds = new Set<string>();

  for (const anchor of anchors) {
    const candidates = eligible.filter((b) => !usedIds.has(b.id));
    const picked = pickNearest(candidates, anchor);
    if (picked && !excludeIds.has(picked.id) && !usedIds.has(picked.id)) {
      retained.push({ ...picked, tier: "yearly" });
      usedIds.add(picked.id);
    }
  }

  return retained;
}

/**
 * Compute the union of daily + weekly + yearly retained backups for one server.
 */
export function computeRetainedBackups(
  options: ComputeRetainedOptions
): RetainedBackup[] {
  const now = options.now ?? new Date();
  const effectiveDaily = clampDailyDays(
    options.serverRetentionDaysOverride ?? options.policy.dailyDays
  );
  const dailyCutoff = addUtcDays(startOfUtcDay(now), -effectiveDaily);

  const daily: RetainedBackup[] = options.backups
    .filter((b) => b.createdAt >= dailyCutoff)
    .map((b) => ({ ...b, tier: "daily" as const }));

  const dailyIds = new Set(daily.map((b) => b.id));

  const weekly = pickWeeklyBackups(
    options.backups,
    dailyIds,
    options.policy.weeklySundays,
    dailyCutoff,
    now
  );

  const weeklyIds = new Set(weekly.map((b) => b.id));
  const excludeForYearly = new Set([...dailyIds, ...weeklyIds]);

  const yearly = pickYearlyBackups(
    options.backups,
    excludeForYearly,
    options.policy.yearlySlots,
    now
  );

  const byId = new Map<string, RetainedBackup>();
  for (const b of [...daily, ...weekly, ...yearly]) {
    if (!byId.has(b.id)) byId.set(b.id, b);
  }

  return [...byId.values()].sort(
    (a, b) => b.createdAt.getTime() - a.createdAt.getTime()
  );
}

/** Map connector DB row values to a validated policy object. */
export function policyFromCollectorRow(row: {
  retention_daily_days: number;
  retention_weekly_sundays: number;
  retention_yearly_slots: number;
}): RetentionPolicy {
  const weekly = [4, 8, 12].includes(row.retention_weekly_sundays)
    ? row.retention_weekly_sundays
    : 4;
  const yearly = ([12, 24, 36] as const).includes(
    row.retention_yearly_slots as 12 | 24 | 36
  )
    ? (row.retention_yearly_slots as 12 | 24 | 36)
    : 12;

  return {
    dailyDays: clampDailyDays(row.retention_daily_days),
    weeklySundays: weekly,
    yearlySlots: yearly,
  };
}
