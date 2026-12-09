// Package downloader is the consumer side of the queue. It runs a
// configurable-size pool of worker goroutines that each pull a row
// from storage.QueueRepo.ClaimNext, stream the file, verify SHA-256,
// confirm with the server, and write a history row.
//
// Concurrency knob ("parallel downloads") lives in Config and can be
// changed live via SetConcurrency.
package downloader

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"go.uber.org/zap"

	"github.com/dbbackuptool/collector/internal/api"
	"github.com/dbbackuptool/collector/internal/events"
	"github.com/dbbackuptool/collector/internal/logger"
	"github.com/dbbackuptool/collector/internal/storage"
)

// Settings is the subset of config the downloader needs.
type Settings struct {
	ParallelDownloads      int
	MaxAttempts            int
	DefaultRetentionDays   int
	DownloadPath           string
	OrganiseByServer       bool
	MinFreeDiskGB          int
	VerifyChecksumOnReplay bool
}

// Deps is the constructor argument bag.
type Deps struct {
	API       *api.Client
	Queue     *storage.QueueRepo
	History   *storage.HistoryRepo
	Overrides *storage.OverridesRepo
	Log       logger.Logger
	Bus       *events.Bus
	Settings  func() Settings
}

// Manager owns the worker pool. Start/Stop are idempotent and safe to
// call from any goroutine.
type Manager struct {
	d Deps

	mu          sync.Mutex
	cancel      context.CancelFunc
	wg          sync.WaitGroup
	running     bool
	parallel    int
	cancelByID  map[string]context.CancelFunc
}

// New constructs a Manager.
func New(d Deps) *Manager {
	return &Manager{
		d:          d,
		cancelByID: make(map[string]context.CancelFunc),
	}
}

// Start launches `parallelDownloads` workers. Each worker loops on the
// queue until ctx is cancelled.
func (m *Manager) Start(ctx context.Context) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.running {
		return
	}
	cctx, cancel := context.WithCancel(ctx)
	m.cancel = cancel
	m.running = true
	m.parallel = m.d.Settings().ParallelDownloads
	if m.parallel < 1 {
		m.parallel = 1
	}
	for i := 0; i < m.parallel; i++ {
		m.wg.Add(1)
		go m.workerLoop(cctx, i+1)
	}
}

// Stop signals workers to stop and waits for them to drain.
func (m *Manager) Stop() {
	m.mu.Lock()
	cancel := m.cancel
	m.running = false
	m.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	m.wg.Wait()
}

// SetConcurrency restarts the worker pool with a new size. The simplest
// safe implementation: stop, start. Live work is already
// transactional in the queue so workers picking up half-state is fine.
func (m *Manager) SetConcurrency(ctx context.Context, n int) {
	m.Stop()
	m.d.Settings() // refresh
	m.parallel = n
	m.Start(ctx)
}

// CancelDownload signals a single in-flight download to stop. The
// worker will see the cancelled context and roll back to `failed`.
func (m *Manager) CancelDownload(backupID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if cancel, ok := m.cancelByID[backupID]; ok {
		cancel()
		return nil
	}
	return errors.New("downloader: not in flight")
}

// registerInFlight is called by the worker to wire up CancelDownload.
func (m *Manager) registerInFlight(backupID string, cancel context.CancelFunc) {
	m.mu.Lock()
	m.cancelByID[backupID] = cancel
	m.mu.Unlock()
}

// releaseInFlight is the symmetric cleanup.
func (m *Manager) releaseInFlight(backupID string) {
	m.mu.Lock()
	delete(m.cancelByID, backupID)
	m.mu.Unlock()
}

func (m *Manager) workerLoop(ctx context.Context, id int) {
	defer m.wg.Done()
	logf := m.d.Log.With(zap.Int("worker", id))
	logf.Info("downloader: worker started")
	defer logf.Info("downloader: worker stopped")

	idleBackoff := time.Second
	const maxIdle = 15 * time.Second

	for {
		if ctx.Err() != nil {
			return
		}
		cfg := m.d.Settings()
		item, err := m.d.Queue.ClaimNext(cfg.MaxAttempts)
		if errors.Is(err, storage.ErrNotFound) {
			select {
			case <-ctx.Done():
				return
			case <-time.After(idleBackoff):
			}
			if idleBackoff < maxIdle {
				idleBackoff *= 2
				if idleBackoff > maxIdle {
					idleBackoff = maxIdle
				}
			}
			continue
		}
		if err != nil {
			logf.Error("claim next failed", zap.Error(err))
			time.Sleep(2 * time.Second)
			continue
		}
		idleBackoff = time.Second

		w := worker{
			parent:   m,
			log:      logf.With(zap.String("backupId", item.BackupID), zap.String("server", item.ServerName)),
			settings: m.d.Settings(),
		}
		if err := w.run(ctx, item); err != nil {
			logf.Warn("download failed",
				zap.String("backupId", item.BackupID), zap.Error(err))
		}
	}
}

// effectiveRetentionDays returns the retention to use for `serverID`,
// honoring per-server overrides.
func (m *Manager) effectiveRetentionDays(serverID int) int {
	def := m.d.Settings().DefaultRetentionDays
	days, err := m.d.Overrides.EffectiveRetentionDays(serverID, def)
	if err != nil {
		return def
	}
	return days
}

// errFatal wraps an error to indicate the worker should give up
// retrying — currently produced by SHA mismatch and 410 Gone.
type errFatal struct{ err error }

func (e *errFatal) Error() string { return e.err.Error() }
func (e *errFatal) Unwrap() error { return e.err }

func fatal(err error) *errFatal { return &errFatal{err: err} }

func errorf(format string, args ...interface{}) error { return fmt.Errorf(format, args...) }
