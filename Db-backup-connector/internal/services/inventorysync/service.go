// Package inventorysync reports which backup files the connector still
// holds on disk to Monitool via POST /api/collector/inventory. Called
// after retention sweeps (and on manual refresh) so the admin UI shows
// an accurate per-connector inventory.
package inventorysync

import (
	"context"
	"time"

	"go.uber.org/zap"

	"github.com/dbbackuptool/collector/internal/api"
	"github.com/dbbackuptool/collector/internal/logger"
	"github.com/dbbackuptool/collector/internal/services/retention"
	"github.com/dbbackuptool/collector/internal/storage"
)

// Settings is the retention policy subset needed to annotate tiers.
type Settings struct {
	DailyRetentionDays   int
	WeeklyRetentionCount int
	YearlyRetentionSlots int
}

// Deps is the dependency bag.
type Deps struct {
	API       *api.Client
	History   *storage.HistoryRepo
	Overrides *storage.OverridesRepo
	Log       logger.Logger
	Settings  func() Settings
}

// Service posts the on-disk backup inventory to Monitool.
type Service struct {
	d Deps
}

// New constructs a Service.
func New(d Deps) *Service { return &Service{d: d} }

const (
	maxAttempts = 4
	baseBackoff = 2 * time.Second
)

// Sync builds a full-replace inventory report from local history and
// POSTs it to Monitool. Retries with exponential backoff on network
// failure; local files are never deleted by a failed sync.
func (s *Service) Sync(ctx context.Context) error {
	entries, err := s.buildEntries()
	if err != nil {
		return err
	}
	req := api.InventoryRequest{
		ReportedAt: time.Now().UTC(),
		Entries:    entries,
	}
	var lastErr error
	backoff := baseBackoff
	for attempt := 1; attempt <= maxAttempts; attempt++ {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		resp, err := s.d.API.PostInventory(ctx, req)
		if err == nil {
			s.d.Log.Info("inventory: synced",
				zap.Int("entries", len(entries)),
				zap.Int("accepted", resp.Accepted),
				zap.Int("removed", resp.Removed),
				zap.Int("skipped", resp.Skipped))
			return nil
		}
		lastErr = err
		if attempt == maxAttempts {
			break
		}
		s.d.Log.Warn("inventory: sync failed, retrying",
			zap.Int("attempt", attempt),
			zap.Duration("backoff", backoff),
			zap.Error(err))
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(backoff):
		}
		backoff *= 2
	}
	return lastErr
}

func (s *Service) buildEntries() ([]api.InventoryEntry, error) {
	serverIDs, err := s.d.History.DistinctServersForRetention()
	if err != nil {
		return nil, err
	}
	cfg := s.d.Settings()
	now := time.Now()
	out := make([]api.InventoryEntry, 0)
	for _, serverID := range serverIDs {
		dailyDays := cfg.DailyRetentionDays
		if s.d.Overrides != nil {
			if d, err := s.d.Overrides.EffectiveRetentionDays(serverID, cfg.DailyRetentionDays); err == nil {
				dailyDays = d
			}
		}
		rows, err := s.d.History.ListOnDiskForRetention(serverID)
		if err != nil {
			return nil, err
		}
		res := retention.Classify(rows, retention.TierConfig{
			DailyDays:   dailyDays,
			WeeklyCount: cfg.WeeklyRetentionCount,
			YearlySlots: cfg.YearlyRetentionSlots,
		}, now)
		for _, row := range rows {
			e := api.InventoryEntry{
				BackupID:      row.BackupID,
				ServerID:      row.ServerID,
				FileSizeBytes: row.FileSize,
			}
			if tier, ok := res.TierByID[row.ID]; ok {
				e.RetentionTier = tier
			}
			out = append(out, e)
		}
	}
	return out, nil
}
