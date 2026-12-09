// Package serversync owns the /api/collector/servers cache. It runs a
// daily refresh and exposes a manual Refresh hook for the UI's
// "Refresh" button.
package serversync

import (
	"context"
	"encoding/json"
	"sync"
	"time"

	"go.uber.org/zap"

	"github.com/dbbackuptool/collector/internal/api"
	"github.com/dbbackuptool/collector/internal/events"
	"github.com/dbbackuptool/collector/internal/logger"
	"github.com/dbbackuptool/collector/internal/storage"
)

// Deps is the dependency bag.
type Deps struct {
	API     *api.Client
	Cache   *storage.ServersRepo
	PollSt  *storage.PollStateRepo
	Log     logger.Logger
	Bus     *events.Bus
}

// Service is a tiny scheduler around api.Client.Servers + cache write.
type Service struct {
	d Deps

	mu      sync.Mutex
	cancel  context.CancelFunc
	running bool
}

// New constructs a Service.
func New(d Deps) *Service { return &Service{d: d} }

// Start launches the daily ticker. Idempotent.
func (s *Service) Start(ctx context.Context) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.running {
		return
	}
	cctx, cancel := context.WithCancel(ctx)
	s.cancel = cancel
	s.running = true
	go s.loop(cctx)
}

// Stop cancels the loop.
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
	// Refresh immediately if cache is empty or older than 24h.
	if shouldRefresh(s.d.Cache) {
		if err := s.Refresh(ctx); err != nil {
			s.d.Log.Warn("serversync: initial refresh failed", zap.Error(err))
		}
	}
	t := time.NewTicker(24 * time.Hour)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			if err := s.Refresh(ctx); err != nil {
				s.d.Log.Warn("serversync: refresh failed", zap.Error(err))
			}
		}
	}
}

// Refresh fetches /api/collector/servers and replaces the cache. The
// UI consumes the cache, not the API directly, so this also drives the
// Servers screen.
func (s *Service) Refresh(ctx context.Context) error {
	resp, err := s.d.API.Servers(ctx)
	if err != nil {
		return err
	}
	items := make([]storage.CachedServer, 0, len(resp.Servers))
	for _, srv := range resp.Servers {
		raw, err := json.Marshal(srv)
		if err != nil {
			return err
		}
		items = append(items, storage.CachedServer{
			ServerID:    srv.ServerID,
			PayloadJSON: string(raw),
			FetchedAt:   resp.ServerTime,
		})
	}
	if err := s.d.Cache.ReplaceAll(items); err != nil {
		return err
	}
	_ = s.d.PollSt.SetServersFetched(time.Now().UTC().Format(time.RFC3339))
	s.d.Bus.Emit(events.TopicServersRefreshed, struct {
		Total int       `json:"total"`
		At    time.Time `json:"at"`
	}{len(items), time.Now()})
	return nil
}

func shouldRefresh(cache *storage.ServersRepo) bool {
	at, err := cache.LastFetched()
	if err != nil || at.IsZero() {
		return true
	}
	return time.Since(at) > 24*time.Hour
}
