package retention

import (
	"sort"
	"time"

	"github.com/dbbackuptool/collector/internal/storage"
)

// TierConfig is the retention policy for a single server.
//
// DailyDays is the number of days back the daily tier covers — every
// backup whose actual creation date is in [today-DailyDays, today] is
// retained. Per-server overridable.
//
// WeeklyCount is the number of past Sunday slots — only the canonical
// values 4, 8, 12 are produced by the UI but the algorithm tolerates
// any non-negative count.
//
// YearlySlots is the *total* number of monthly-anchor slots distributed
// across the last 12 months. The UI emits 12 / 24 / 36; we derive
// slotsPerMonth = YearlySlots / 12 and use anchorDays() below to map
// that to actual days-of-month. Other values still work — they degrade
// to 0 anchors per month if YearlySlots < 12.
type TierConfig struct {
	DailyDays   int
	WeeklyCount int
	YearlySlots int
}

// Tier identifies which retention rule is currently keeping a row
// alive. A row appears under exactly one tier — the first one that
// claims it walking daily → weekly → yearly. Rows in no tier (i.e.
// expired) are simply absent from ClassifyResult.TierByID.
//
// These string constants are also the JSON values surfaced to the UI
// via HistoryItem.Tier, so renaming them is a wire-format change.
const (
	TierDaily   = "daily"
	TierWeekly  = "weekly"
	TierYearly  = "yearly"
	TierExpired = "expired" // never stored on TierByID; UI-only label
)

// ClassifyResult is the output of Classify. Keep/Drop are the existing
// id-list contract used by the retention service. TierByID exposes
// *which* tier kept each row so callers (today: the bindings layer
// that powers the Servers tab) can render tier-grouped views without
// re-running calendar math.
//
// TierByID contains an entry only for rows in Keep — drop rows are
// implicitly TierExpired.
type ClassifyResult struct {
	Keep     []int64
	Drop     []int64
	TierByID map[int64]string
}

// Classify partitions on-disk history rows into keep + drop using
// `now` as the reference point. Pure: no DB, no clock, no logging,
// no map iteration order dependency in the output (we always sort).
//
// `rows` must be ordered newest-first by BackupCreatedAt. The caller
// (HistoryRepo.ListOnDiskForRetention) does this with SQL ORDER BY.
//
// Tier order is daily → weekly → yearly. A row claimed by an earlier
// tier is automatically retained and skipped by later tiers — both
// for efficiency and to give the UI a single, stable tier label per
// row (a row that is both in the daily window and on a Sunday reads
// as "daily" while it is young, then becomes "weekly" after the daily
// window has aged past it).
//
// Calendar arithmetic uses `now`'s timezone. The retention service
// passes `time.Now()` so this is the connector's local TZ — what an
// operator means when they say "Sunday's backup".
func Classify(rows []storage.HistoryItem, cfg TierConfig, now time.Time) ClassifyResult {
	if len(rows) == 0 {
		return ClassifyResult{TierByID: map[int64]string{}}
	}

	loc := now.Location()
	tierByID := make(map[int64]string, len(rows))

	// Tier 1 — daily: every row whose calendar date is within the
	// last DailyDays days (inclusive of today). startOfDay is used so
	// "7 days" means 7 calendar days regardless of the current time.
	if cfg.DailyDays > 0 {
		cutoff := startOfDay(now, loc).AddDate(0, 0, -(cfg.DailyDays - 1))
		for _, r := range rows {
			if !r.BackupCreatedAt.Before(cutoff) {
				tierByID[r.ID] = TierDaily
			}
		}
	}

	// Tier 2 — weekly: the WeeklyCount most recent past Sundays.
	//
	// For each Sunday we pick the latest unclaimed row on that
	// calendar day. If no backup exists on Sunday at all (the source
	// DB was offline that day, the operator was on vacation, etc.)
	// we fall back to Saturday and then to Monday — Saturday first
	// because the night before is usually a closer snapshot of
	// "Sunday morning" state than the day after.
	//
	// We do *not* fall back when a Sunday row exists but is already
	// claimed by daily — that Sunday is already retained, so spending
	// another row on Saturday/Monday would just duplicate coverage.
	if cfg.WeeklyCount > 0 {
		sundays := mostRecentSundays(now, loc, cfg.WeeklyCount)
		for _, sunday := range sundays {
			if id, ok := pickLatestOnDate(rows, sunday, tierByID); ok {
				tierByID[id] = TierWeekly
				continue
			}
			if hasRowOnDate(rows, sunday, loc) {
				// Sunday has a backup but it is claimed by another
				// tier. Skip the fallback — coverage is preserved.
				continue
			}
			// No Sunday backup at all → ±1 day fallback.
			saturday := sunday.AddDate(0, 0, -1)
			monday := sunday.AddDate(0, 0, 1)
			if id, ok := pickLatestOnDate(rows, saturday, tierByID); ok {
				tierByID[id] = TierWeekly
				continue
			}
			if id, ok := pickLatestOnDate(rows, monday, tierByID); ok {
				tierByID[id] = TierWeekly
				continue
			}
		}
	}

	// Tier 3 — yearly: for each of the last 12 months (current month
	// counts), build slotsPerMonth anchor days. For each anchor pick
	// the row in that month whose calendar date is *closest* to the
	// anchor day (ties → latest BackupCreatedAt). A month with no
	// rows contributes nothing. Already-claimed rows are skipped so
	// each anchor consumes a distinct row.
	if cfg.YearlySlots > 0 {
		slotsPerMonth := cfg.YearlySlots / 12
		if slotsPerMonth > 0 {
			byMonth := groupByMonth(rows, loc)
			thisMonth := time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, loc)
			for i := 0; i < 12; i++ {
				m := thisMonth.AddDate(0, -i, 0)
				monthRows := byMonth[monthKey(m)]
				if len(monthRows) == 0 {
					continue
				}
				anchors := anchorDays(slotsPerMonth, lastDayOfMonth(m))
				for _, day := range anchors {
					if id, ok := pickClosestToDay(monthRows, day, tierByID); ok {
						tierByID[id] = TierYearly
					}
				}
			}
		}
	}

	keep := make([]int64, 0, len(tierByID))
	drop := make([]int64, 0, len(rows)-len(tierByID))
	for _, r := range rows {
		if _, ok := tierByID[r.ID]; ok {
			keep = append(keep, r.ID)
		} else {
			drop = append(drop, r.ID)
		}
	}
	// Stable order keeps tests deterministic and SQL IN-clauses small
	// (no duplicate ids to worry about).
	sort.Slice(keep, func(i, j int) bool { return keep[i] < keep[j] })
	sort.Slice(drop, func(i, j int) bool { return drop[i] < drop[j] })
	return ClassifyResult{Keep: keep, Drop: drop, TierByID: tierByID}
}

// startOfDay returns midnight on the calendar day containing `t`.
func startOfDay(t time.Time, loc *time.Location) time.Time {
	y, m, d := t.In(loc).Date()
	return time.Date(y, m, d, 0, 0, 0, 0, loc)
}

// sameDay reports whether a and b fall on the same calendar day in loc.
func sameDay(a, b time.Time, loc *time.Location) bool {
	ay, am, ad := a.In(loc).Date()
	by, bm, bd := b.In(loc).Date()
	return ay == by && am == bm && ad == bd
}

// mostRecentSundays returns the `count` most recent past Sunday
// calendar dates (midnight, in loc). Today counts as a Sunday slot
// when it is itself a Sunday.
func mostRecentSundays(now time.Time, loc *time.Location, count int) []time.Time {
	out := make([]time.Time, 0, count)
	day := startOfDay(now, loc)
	// Walk back to the most recent Sunday (offset 0..6 days).
	for day.Weekday() != time.Sunday {
		day = day.AddDate(0, 0, -1)
	}
	for i := 0; i < count; i++ {
		out = append(out, day)
		day = day.AddDate(0, 0, -7)
	}
	return out
}

// hasRowOnDate reports whether any row falls on the given calendar
// date, regardless of whether it has been claimed by an earlier tier.
// Used by the weekly tier to distinguish "Sunday has a backup but it
// was claimed by daily" (no fallback wanted) from "Sunday has no
// backup at all" (try Saturday/Monday).
func hasRowOnDate(rows []storage.HistoryItem, date time.Time, loc *time.Location) bool {
	for _, r := range rows {
		if sameDay(r.BackupCreatedAt, date, loc) {
			return true
		}
	}
	return false
}

// pickLatestOnDate finds the row with the latest BackupCreatedAt that
// falls on the given calendar date and is not already in `skip`.
// Returns false if none match.
func pickLatestOnDate(rows []storage.HistoryItem, date time.Time, skip map[int64]string) (int64, bool) {
	loc := date.Location()
	var (
		bestID int64
		bestT  time.Time
		found  bool
	)
	for _, r := range rows {
		if _, alreadyKept := skip[r.ID]; alreadyKept {
			continue
		}
		if !sameDay(r.BackupCreatedAt, date, loc) {
			continue
		}
		if !found || r.BackupCreatedAt.After(bestT) {
			bestID = r.ID
			bestT = r.BackupCreatedAt
			found = true
		}
	}
	return bestID, found
}

// monthKey is a stable string of the form "2026-06" used to bucket
// rows by calendar month. Using a string avoids tracking pointer
// identity for time.Time inside maps.
func monthKey(t time.Time) string {
	return t.Format("2006-01")
}

// groupByMonth buckets rows by their BackupCreatedAt month. Within
// each bucket order is preserved from the input (newest first), which
// is what pickClosestToDay relies on for tie-breaking.
func groupByMonth(rows []storage.HistoryItem, loc *time.Location) map[string][]storage.HistoryItem {
	out := make(map[string][]storage.HistoryItem)
	for _, r := range rows {
		k := monthKey(r.BackupCreatedAt.In(loc))
		out[k] = append(out[k], r)
	}
	return out
}

// anchorDays returns the days-of-month that act as yearly-tier anchors
// for `slotsPerMonth`. The plan defines:
//
//	1 anchor  → [lastDay]
//	2 anchors → [15, lastDay]
//	3 anchors → [10, 20, lastDay]
//
// For larger or smaller values we degrade gracefully — never panic, never
// return an empty result for slotsPerMonth ≥ 1 (the last day is always
// included so at least one slot per month exists).
func anchorDays(slotsPerMonth, lastDay int) []int {
	switch slotsPerMonth {
	case 0:
		return nil
	case 1:
		return []int{lastDay}
	case 2:
		return []int{15, lastDay}
	case 3:
		return []int{10, 20, lastDay}
	default:
		// Future-proofing: spread evenly through the month and append
		// the last day. This branch is unreachable from the UI today.
		out := make([]int, 0, slotsPerMonth)
		step := lastDay / slotsPerMonth
		if step < 1 {
			step = 1
		}
		for d := step; d < lastDay; d += step {
			out = append(out, d)
		}
		out = append(out, lastDay)
		return out
	}
}

// lastDayOfMonth returns the last calendar day (28, 29, 30, or 31) of
// the month containing `t`. Implemented by going to day 0 of the next
// month — Go's time.Date normalises this to the previous month's last
// day, including leap-year February.
func lastDayOfMonth(t time.Time) int {
	y, m, _ := t.Date()
	return time.Date(y, m+1, 0, 0, 0, 0, 0, t.Location()).Day()
}

// pickClosestToDay returns the row in `rows` (already filtered to one
// month) whose calendar day is closest to `targetDay`. Ties resolve to
// the row with the latest BackupCreatedAt. Rows already in `skip` are
// excluded so each month-anchor consumes a distinct row.
func pickClosestToDay(rows []storage.HistoryItem, targetDay int, skip map[int64]string) (int64, bool) {
	var (
		bestID   int64
		bestDist = 32 // larger than any possible day-distance
		bestT    time.Time
		found    bool
	)
	for _, r := range rows {
		if _, alreadyKept := skip[r.ID]; alreadyKept {
			continue
		}
		dist := absInt(r.BackupCreatedAt.Day() - targetDay)
		switch {
		case !found, dist < bestDist:
			bestID = r.ID
			bestDist = dist
			bestT = r.BackupCreatedAt
			found = true
		case dist == bestDist && r.BackupCreatedAt.After(bestT):
			bestID = r.ID
			bestT = r.BackupCreatedAt
		}
	}
	return bestID, found
}

func absInt(n int) int {
	if n < 0 {
		return -n
	}
	return n
}
