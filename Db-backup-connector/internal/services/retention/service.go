// Package retention enforces per-server tiered retention against the
// local on-disk backup files. It is decoupled from the download path
// entirely — once a file is in `history`, this service is the only
// thing that deletes it.
//
// The policy has three tiers, applied per server, all keyed off the
// actual DB-side backup creation date (history.backup_created_at):
//
//   1. Daily   — keep every backup from the last DailyDays days.
//   2. Weekly  — keep one backup for each of the last WeeklyCount
//                Sundays (Sunday in the connector's local timezone).
//                If no backup exists on a given Sunday we fall back
//                to Saturday, then Monday — so a missed Sunday does
//                not leave a hole in the weekly tier.
//   3. Yearly  — keep slotsPerMonth = YearlySlots/12 anchor snapshots
//                per month for the last 12 months: 1 → end-of-month;
//                2 → 15th + end-of-month; 3 → 10th + 20th +
//                end-of-month. For a missing anchor day we pick the
//                row in the same month closest to the anchor.
//
// Each scheduled sweep re-runs classification — the keep/drop decision
// depends on what other rows exist, so it cannot be stamped per-row at
// insert time the way the old "delete after N days" rule was.
package retention

import (
	"context"
	"os"
	"sync"
	"time"

	"go.uber.org/zap"

	"github.com/dbbackuptool/collector/internal/events"
	"github.com/dbbackuptool/collector/internal/logger"
	"github.com/dbbackuptool/collector/internal/storage"
)

// Settings is the subset of config we consume.
type Settings struct {
	// DailyRetentionDays is the global default for the daily tier (the
	// number of days back to retain every backup). Per-server overrides
	// in `server_overrides.retention_days` replace this for one server
	// — they do not affect the weekly/yearly tiers.
	DailyRetentionDays int
	// WeeklyRetentionCount is the number of past Sunday slots to retain
	// (typically 4, 8, or 12 from the UI dropdown). Global for every
	// server.
	WeeklyRetentionCount int
	// YearlyRetentionSlots is the *total* number of monthly-anchor
	// slots distributed across the last 12 months (typically 12, 24,
	// or 36 from the UI dropdown). Global for every server.
	YearlyRetentionSlots int
	// HistoryRetentionDays is the grace period (in days) we keep a
	// history row after its file has already been purged. After that
	// the row is hard-deleted so the connector's SQLite file stops
	// growing forever. <= 0 disables row deletion entirely.
	HistoryRetentionDays int
}

// Deps is the dependency bag.
type Deps struct {
	History   *storage.HistoryRepo
	Overrides *storage.OverridesRepo
	// State persists the "last_vacuum_at" timestamp across restarts so
	// a connector that boots frequently does not vacuum every time.
	State *storage.SettingsRepo
	// Vacuum is called weekly (see vacuumInterval) to rewrite the DB
	// file and reclaim space freed by row deletes. Optional — services
	// without a DB handle can leave it nil.
	Vacuum   func() error
	Log      logger.Logger
	Bus      *events.Bus
	Settings func() Settings
	// SyncInventory posts the on-disk backup list to Monitool after
	// each retention sweep. Optional — nil skips the POST.
	SyncInventory func(ctx context.Context) error
}

const (
	// vacuumInterval is how often we VACUUM the SQLite file. A week
	// matches the rhythm of row deletions (startup sweeps; typical
	// daily volume is low), gives the file long enough to develop free
	// pages worth reclaiming, and keeps the blocking cost off the
	// hot path.
	vacuumInterval = 7 * 24 * time.Hour
	// startupPurgeDelay defers file deletes after the connector boots so
	// the initial classify pass does not compete with catch-up downloads
	// on the same disk. Classification still runs immediately.
	startupPurgeDelay = time.Hour
	// startupFallbackDelay runs a second classify + purge pass after boot.
	// Office PCs boot ~10:00 and backups land from ~12:00 — the 1 h grace
	// purge may run before new rows exist; this fallback re-classifies
	// once downloads have had time to finish (and before the PC shuts
	// down in the evening). Only fires while the connector stays running.
	startupFallbackDelay = 3 * time.Hour
	// dailySweepInterval re-runs classify + purge + inventory sync on
	// always-on (24x7) connectors that never reboot. Office PCs get the
	// same passes at boot (+1 h, +3 h); this ticker is their calendar-day
	// equivalent for long uptimes.
	dailySweepInterval = 24 * time.Hour
	// lastVacuumKey is the app_settings key holding the RFC3339
	// timestamp of the last successful VACUUM.
	lastVacuumKey = "last_vacuum_at"
)

// Service runs startup retention sweeps plus exposes manual helpers for
// the UI ("Apply changes now" after editing retention).
type Service struct {
	d Deps

	mu        sync.Mutex
	cancel    context.CancelFunc
	running   bool
	startedAt time.Time
}

// New constructs a Service.
func New(d Deps) *Service { return &Service{d: d} }

// Start launches the background goroutine. Idempotent.
func (s *Service) Start(ctx context.Context) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.running {
		return
	}
	cctx, cancel := context.WithCancel(ctx)
	s.cancel = cancel
	s.startedAt = time.Now()
	s.running = true
	go s.loop(cctx)
}

// Stop cancels the goroutine.
func (s *Service) Stop() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.running {
		return
	}
	s.cancel()
	s.running = false
}

func (s *Service) loop(ctx context.Context) {
	// Classify immediately at boot (purge may defer — see startupPurgeDelay),
	// then one-shot passes at 1 h (first purge) and 3 h (re-classify after
	// noon backups land on office PCs). A daily ticker covers 24x7
	// connectors that stay up for days without rebooting.
	if err := s.runOnce(ctx, false); err != nil {
		s.d.Log.Warn("retention: initial sweep failed", zap.Error(err))
	}
	go s.runAfterStartupGrace(ctx)
	go s.runStartupFallback(ctx)
	// The daily ticker drives both the tiered file sweep (classify +
	// purge + inventory POST) and the heavier SQLite maintenance (row
	// hard-delete + VACUUM). 24h is the resolution; maybeVacuum checks
	// the persisted last-vacuum timestamp before actually doing work.
	daily := time.NewTicker(dailySweepInterval)
	defer daily.Stop()
	// Run maintenance once at startup too — keeps long-uptime restarts
	// from skipping a week's worth of accumulated free pages.
	s.runMaintenance(ctx)
	for {
		select {
		case <-ctx.Done():
			return
		case <-daily.C:
			s.d.Log.Info("retention: running daily sweep")
			if err := s.runOnce(ctx, false); err != nil {
				s.d.Log.Warn("retention: daily sweep failed", zap.Error(err))
			}
			s.runMaintenance(ctx)
		}
	}
}

// runAfterStartupGrace waits out the post-boot purge delay, then runs
// one classify + purge pass so expired files are removed without
// competing with the initial catch-up download burst.
func (s *Service) runAfterStartupGrace(ctx context.Context) {
	remaining := s.purgeGraceRemaining()
	if remaining <= 0 {
		return
	}
	timer := time.NewTimer(remaining)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return
	case <-timer.C:
		if err := s.runOnce(ctx, false); err != nil {
			s.d.Log.Warn("retention: post-grace sweep failed", zap.Error(err))
		}
	}
}

// runStartupFallback re-runs classify + purge startupFallbackDelay after
// boot. This is the fallback for daily office PCs: the 1 h grace purge
// may finish before 12:00 backups are downloaded, so we classify again
// once those rows exist and drop any losers that the new backups
// displaced (e.g. an older Sunday slot).
func (s *Service) runStartupFallback(ctx context.Context) {
	timer := time.NewTimer(startupFallbackDelay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return
	case <-timer.C:
		s.d.Log.Info("retention: running startup fallback sweep")
		if err := s.runOnce(ctx, false); err != nil {
			s.d.Log.Warn("retention: startup fallback sweep failed", zap.Error(err))
		}
	}
}

// RunOnce performs one sweep. File deletes are skipped for
// startupPurgeDelay after the service starts so boot-time classify
// does not compete with catch-up downloads. Manual triggers and
// policy-change paths call runOnce with forcePurge instead.
func (s *Service) RunOnce(ctx context.Context) error {
	return s.runOnce(ctx, false)
}

func (s *Service) runOnce(ctx context.Context, forcePurge bool) error {
	if err := s.classifyAll(ctx); err != nil {
		s.d.Log.Warn("retention: classify pass failed", zap.Error(err))
		// Continue to the purge pass — earlier sweeps may have already
		// marked rows expired and we don't want a transient classifier
		// failure to also block the file deletes.
	}
	var purgeErr error
	if !forcePurge && s.purgeDeferred() {
		s.d.Log.Info("retention: purge deferred during startup grace period",
			zap.Duration("remaining", s.purgeGraceRemaining()))
	} else {
		purgeErr = s.purgeFiles(ctx)
	}
	s.syncInventory(ctx)
	return purgeErr
}

func (s *Service) syncInventory(ctx context.Context) {
	if s.d.SyncInventory == nil {
		return
	}
	if err := s.d.SyncInventory(ctx); err != nil {
		s.d.Log.Warn("retention: inventory sync failed", zap.Error(err))
	}
}

func (s *Service) purgeDeferred() bool {
	if s.startedAt.IsZero() {
		return false
	}
	return time.Since(s.startedAt) < startupPurgeDelay
}

func (s *Service) purgeGraceRemaining() time.Duration {
	if s.startedAt.IsZero() {
		return 0
	}
	remaining := startupPurgeDelay - time.Since(s.startedAt)
	if remaining < 0 {
		return 0
	}
	return remaining
}

// classifyAll iterates every server with on-disk backups and applies
// the tiered classifier. The keep/drop decision is recomputed every
// sweep — it depends on what other rows exist, so we cannot stamp
// retention_expires_at once at insert time.
func (s *Service) classifyAll(ctx context.Context) error {
	servers, err := s.d.History.DistinctServersForRetention()
	if err != nil {
		return err
	}
	now := time.Now()
	for _, serverID := range servers {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		cfg := s.tierConfigFor(serverID)
		rows, err := s.d.History.ListOnDiskForRetention(serverID)
		if err != nil {
			s.d.Log.Warn("retention: list rows failed",
				zap.Int("serverId", serverID), zap.Error(err))
			continue
		}
		res := Classify(rows, cfg, now)
		if err := s.d.History.MarkRetainedBatch(res.Keep); err != nil {
			s.d.Log.Warn("retention: mark retained failed",
				zap.Int("serverId", serverID), zap.Error(err))
		}
		if err := s.d.History.MarkExpiredBatch(res.Drop); err != nil {
			s.d.Log.Warn("retention: mark expired failed",
				zap.Int("serverId", serverID), zap.Error(err))
		}
		if len(res.Drop) > 0 {
			s.d.Log.Info("retention: classified",
				zap.Int("serverId", serverID),
				zap.Int("keep", len(res.Keep)),
				zap.Int("drop", len(res.Drop)),
				zap.Int("dailyDays", cfg.DailyDays),
				zap.Int("weeklyCount", cfg.WeeklyCount),
				zap.Int("yearlySlots", cfg.YearlySlots))
		}
	}
	return nil
}

// purgeFiles is the legacy file-deletion loop. Unchanged from the
// pre-tiered design — DueForPurge returns rows whose
// retention_expires_at is in the past and we os.Remove() each one.
func (s *Service) purgeFiles(ctx context.Context) error {
	due, err := s.d.History.DueForPurge(time.Now(), 500)
	if err != nil {
		return err
	}
	if len(due) == 0 {
		return nil
	}
	for _, h := range due {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if h.FilePath != "" {
			if err := os.Remove(h.FilePath); err != nil && !os.IsNotExist(err) {
				s.d.Log.Warn("retention: remove file failed",
					zap.String("path", h.FilePath), zap.Error(err))
				continue
			}
		}
		if err := s.d.History.MarkPurged(h.ID); err != nil {
			s.d.Log.Warn("retention: mark purged failed", zap.Error(err))
			continue
		}
		s.d.Log.Info("retention: purged",
			zap.String("backupId", h.BackupID), zap.String("server", h.ServerName))
	}
	s.d.Bus.Emit(events.TopicNotice, map[string]interface{}{
		"level": "info",
		"title": "Retention sweep",
		"body":  okMsg(len(due)),
	})
	return nil
}

// tierConfigFor returns the effective TierConfig for one server. The
// daily window honours per-server `retention_days` overrides; weekly
// and yearly are global only (per the plan — the UI never exposes
// per-server overrides for those two tiers).
func (s *Service) tierConfigFor(serverID int) TierConfig {
	cfg := s.d.Settings()
	dailyDays := cfg.DailyRetentionDays
	if s.d.Overrides != nil {
		if d, err := s.d.Overrides.EffectiveRetentionDays(serverID, cfg.DailyRetentionDays); err == nil {
			dailyDays = d
		}
	}
	return TierConfig{
		DailyDays:   dailyDays,
		WeeklyCount: cfg.WeeklyRetentionCount,
		YearlySlots: cfg.YearlyRetentionSlots,
	}
}

// runMaintenance does the two jobs that keep the SQLite file bounded:
//   1. Hard-delete history rows whose grace period since `purged_at`
//      has elapsed (governed by Settings.HistoryRetentionDays).
//   2. VACUUM the database at most once per vacuumInterval, gated by
//      the persisted `last_vacuum_at` timestamp so a restart-heavy
//      collector does not thrash the file.
//
// Errors are logged but never returned — the caller runs this on a
// timer and must not stop maintenance just because one VACUUM failed.
func (s *Service) runMaintenance(ctx context.Context) {
	if ctx.Err() != nil {
		return
	}
	s.purgeOldHistoryRows()
	s.maybeVacuum()
}

// purgeOldHistoryRows deletes history rows whose backup files were
// purged more than HistoryRetentionDays ago. The audit trail stays for
// the grace period so operators can still see "what was downloaded
// last month" — but does not survive forever.
func (s *Service) purgeOldHistoryRows() {
	graceDays := s.d.Settings().HistoryRetentionDays
	if graceDays <= 0 {
		return // disabled: keep every row (unbounded — caller's choice)
	}
	cutoff := time.Now().Add(-time.Duration(graceDays) * 24 * time.Hour)
	n, err := s.d.History.DeletePurged(cutoff)
	if err != nil {
		s.d.Log.Warn("retention: delete old history rows failed", zap.Error(err))
		return
	}
	if n > 0 {
		s.d.Log.Info("retention: hard-deleted history rows",
			zap.Int64("count", n), zap.Int("graceDays", graceDays))
	}
}

// maybeVacuum runs VACUUM only if vacuumInterval has elapsed since the
// last successful run. Last-vacuum is stored in app_settings (not in
// memory) so the gate survives process restarts.
func (s *Service) maybeVacuum() {
	if s.d.Vacuum == nil || s.d.State == nil {
		return
	}
	prev, _ := s.d.State.Get(lastVacuumKey)
	if prev != "" {
		if t, err := time.Parse(time.RFC3339, prev); err == nil {
			if time.Since(t) < vacuumInterval {
				return
			}
		}
	}
	start := time.Now()
	if err := s.d.Vacuum(); err != nil {
		s.d.Log.Warn("retention: VACUUM failed", zap.Error(err))
		return
	}
	if err := s.d.State.Set(lastVacuumKey, time.Now().UTC().Format(time.RFC3339)); err != nil {
		s.d.Log.Warn("retention: persist last_vacuum_at failed", zap.Error(err))
	}
	s.d.Log.Info("retention: VACUUM complete", zap.Duration("elapsed", time.Since(start)))
}

// ApplyPolicyChange forces a classification + purge sweep right now.
// Triggered by Settings save (any retention-related field) and by
// per-server override save/clear. Centralising this means the UI's
// "Apply changes now" path uses the same runOnce helper — no risk
// of the two diverging.
// RunOnceForced performs classify + purge immediately, bypassing the
// startup file-delete grace window. Used by manual triggers.
func (s *Service) RunOnceForced(ctx context.Context) error {
	return s.runOnce(ctx, true)
}

func (s *Service) ApplyPolicyChange(ctx context.Context) error {
	return s.runOnce(ctx, true)
}

// ApplyDefaultChange is kept for backwards compatibility with the
// bindings layer. The argument is ignored — the Service reads the
// global default via its Settings() function on every sweep.
func (s *Service) ApplyDefaultChange(ctx context.Context, _ int) error {
	return s.ApplyPolicyChange(ctx)
}

// ApplyServerChange is kept for backwards compatibility with the
// bindings layer. Both arguments are ignored — the per-server override
// is read from OverridesRepo on every sweep, so a fresh sweep is the
// canonical way to apply a saved override.
func (s *Service) ApplyServerChange(ctx context.Context, _ int, _ int) error {
	return s.ApplyPolicyChange(ctx)
}

func okMsg(n int) string {
	switch n {
	case 0:
		return "Nothing to purge."
	case 1:
		return "1 file purged."
	default:
		return itoa(n) + " files purged."
	}
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var buf [20]byte
	i := len(buf)
	neg := n < 0
	if neg {
		n = -n
	}
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}
