// Package reconcile is the safety-net loop. Every 5 minutes it walks
// the queue + the downloads directory looking for inconsistencies left
// behind by crashes:
//   * `downloading` rows whose worker died (>30 min idle) → reset to queued
//   * `revoked` rows with a partial file → delete file + row
//   * orphan `*.part` files with no queue row → delete
package reconcile

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"go.uber.org/zap"

	"github.com/dbbackuptool/collector/internal/logger"
	"github.com/dbbackuptool/collector/internal/storage"
)

// Settings is the subset of config we consume.
type Settings struct {
	DownloadPath string
}

// Deps is the dependency bag.
type Deps struct {
	Queue    *storage.QueueRepo
	History  *storage.HistoryRepo
	Log      logger.Logger
	Settings func() Settings
}

// Service runs the 5-minute reconcile loop.
type Service struct {
	d Deps

	mu      sync.Mutex
	cancel  context.CancelFunc
	running bool
}

// New constructs a Service.
func New(d Deps) *Service { return &Service{d: d} }

// Start launches the loop.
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
	// First tick is delayed so we don't fight the downloader at startup.
	t := time.NewTicker(5 * time.Minute)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			if err := s.RunOnce(ctx); err != nil {
				s.d.Log.Warn("reconcile sweep failed", zap.Error(err))
			}
		}
	}
}

// RunOnce performs one reconcile pass. Exposed for the manual
// "Reconcile now" action in the UI.
func (s *Service) RunOnce(ctx context.Context) error {
	if ids, err := s.d.Queue.ResetStuck(30 * time.Minute); err != nil {
		return err
	} else if len(ids) > 0 {
		s.d.Log.Info("reconcile: reset stuck downloads", zap.Strings("backupIds", ids))
	}

	// Clean up `revoked` rows + their partial files.
	revoked, err := s.d.Queue.List(storage.QueueRevoked)
	if err == nil {
		for _, it := range revoked {
			if it.FilePath != "" {
				_ = os.Remove(it.FilePath + ".part")
			}
			if err := s.d.Queue.Delete(it.BackupID); err != nil {
				s.d.Log.Warn("reconcile: delete revoked row failed",
					zap.String("backupId", it.BackupID), zap.Error(err))
			}
		}
	}

	// Orphan-file cleanup.
	if err := s.cleanOrphans(); err != nil {
		s.d.Log.Warn("reconcile: orphan cleanup failed", zap.Error(err))
	}
	return nil
}

// cleanOrphans removes `.part` files that are older than 24h and have
// no matching queue row. This handles the case where the queue table
// was wiped (factory reset, debug delete) but files lingered.
func (s *Service) cleanOrphans() error {
	root := s.d.Settings().DownloadPath
	if root == "" {
		return nil
	}
	queued, err := s.d.Queue.List()
	if err != nil {
		return err
	}
	known := make(map[string]struct{}, len(queued))
	for _, q := range queued {
		if q.FilePath != "" {
			known[filepath.Clean(q.FilePath+".part")] = struct{}{}
			known[filepath.Clean(q.FilePath)] = struct{}{}
		}
	}
	cutoff := time.Now().Add(-24 * time.Hour)

	return filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
		if err != nil || info.IsDir() {
			return nil
		}
		if !strings.HasSuffix(strings.ToLower(info.Name()), ".part") {
			return nil
		}
		if _, ok := known[filepath.Clean(path)]; ok {
			return nil
		}
		if info.ModTime().After(cutoff) {
			return nil
		}
		if err := os.Remove(path); err != nil {
			s.d.Log.Warn("reconcile: orphan remove failed",
				zap.String("path", path), zap.Error(err))
		} else {
			s.d.Log.Info("reconcile: removed orphan", zap.String("path", path))
		}
		return nil
	})
}
