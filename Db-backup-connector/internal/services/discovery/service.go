// Package discovery couples the SSE listener and the 2-minute poller
// behind a single Service interface so the rest of the app sees one
// thing: "find new backups and put them on the queue". Both channels
// dedupe through the same queue repository.
package discovery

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

// ConnectionMode is reported to the UI for the status pill.
type ConnectionMode string

const (
	ModeDual    ConnectionMode = "dual"    // SSE + polling
	ModeSSE     ConnectionMode = "sse"     // SSE only (polling disabled in settings)
	ModePolling ConnectionMode = "polling" // SSE failed/disabled, polling only
	ModeOffline ConnectionMode = "offline" // both failing
)

// Status is the structured payload broadcast on TopicConnectionStatus.
// The *Error* fields are the cleaned, UI-friendly view of the last
// failure — `LastErrorCode` carries an upstream identifier such as
// `ERR_NGROK_3200` so the operator can google or report it.
type Status struct {
	Mode            ConnectionMode `json:"mode"`
	SSEConnected    bool           `json:"sseConnected"`
	LastPollOK      *time.Time     `json:"lastPollOk,omitempty"`
	LastError       string         `json:"lastError,omitempty"`
	LastErrorCode   string         `json:"lastErrorCode,omitempty"`
	LastErrorReason string         `json:"lastErrorReason,omitempty"`
	LastErrorTitle  string         `json:"lastErrorTitle,omitempty"`
	LastErrorHint   string         `json:"lastErrorHint,omitempty"`
	LastErrorAt     *time.Time     `json:"lastErrorAt,omitempty"`
	NextPollAt      *time.Time     `json:"nextPollAt,omitempty"`
}

// Settings is the subset of config the discovery loop needs.
type Settings struct {
	PollIntervalSeconds int
	SSEEnabled          bool
	// PollingEnabled, when false, switches to SSE-only mode: /poll runs
	// every 10 minutes as a fallback while SSE handles push events.
	// The loop keeps spinning so flipping the flag back on resumes the
	// faster user-configured interval. Manual ForcePoll is not gated.
	PollingEnabled bool
}

// Service wires together the SSE goroutine and the polling goroutine.
// It is started via Start and stopped via Stop. Both methods are
// idempotent.
type Service struct {
	apic    *api.Client
	queue   *storage.QueueRepo
	pollst  *storage.PollStateRepo
	log     logger.Logger
	bus     *events.Bus
	getCfg  func() Settings
	catchUp func(context.Context)

	mu        sync.Mutex
	cancelAll context.CancelFunc
	running   bool

	statusMu sync.RWMutex
	status   Status
}

// Deps is the constructor argument bag — keeps New tidy.
type Deps struct {
	API      *api.Client
	Queue    *storage.QueueRepo
	PollSt   *storage.PollStateRepo
	Log      logger.Logger
	Bus      *events.Bus
	Settings func() Settings
	// CatchUp, if set, is invoked when the SSE channel reconnects
	// after a failure. The hook is expected to perform any
	// "we may have missed events" recovery actions (typically:
	// ForcePoll + serversync.Refresh). When nil, the SSE adapter
	// falls back to a plain ForcePoll on the Service itself.
	CatchUp func(ctx context.Context)
}

// New wires a Service with its dependencies. The Service is not
// running until Start is called.
func New(d Deps) *Service {
	return &Service{
		apic:    d.API,
		queue:   d.Queue,
		pollst:  d.PollSt,
		log:     d.Log,
		bus:     d.Bus,
		getCfg:  d.Settings,
		catchUp: d.CatchUp,
		status:  Status{Mode: ModeOffline},
	}
}

// Start launches the two background goroutines. If already running,
// it's a no-op.
func (s *Service) Start(ctx context.Context) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.running {
		return
	}
	cctx, cancel := context.WithCancel(ctx)
	s.cancelAll = cancel
	s.running = true

	go s.runPoller(cctx)
	if s.getCfg().SSEEnabled {
		go s.runSSE(cctx)
	}
}

// Stop cancels both goroutines and waits for them to drain.
func (s *Service) Stop() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.running {
		return
	}
	s.cancelAll()
	s.running = false
}

// Status returns the current connection status snapshot.
func (s *Service) Status() Status {
	s.statusMu.RLock()
	defer s.statusMu.RUnlock()
	return s.status
}

// sseLiveMode is the Mode to use when SSE is connected. It's "dual"
// only when polling is also turned on by the operator; with polling
// disabled in settings the badge says "SSE only" instead of pretending
// background polling is contributing.
func (s *Service) sseLiveMode() ConnectionMode {
	if s.getCfg().PollingEnabled {
		return ModeDual
	}
	return ModeSSE
}

// RefreshStatus recomputes the Mode against the current settings and
// connection flags, then emits the snapshot. Called after the operator
// flips PollingEnabled / SSEEnabled in Settings so the topbar updates
// immediately instead of waiting for the next poll/SSE tick.
func (s *Service) RefreshStatus() {
	cfg := s.getCfg()
	s.setStatus(func(st *Status) {
		switch {
		case st.SSEConnected:
			if cfg.PollingEnabled {
				st.Mode = ModeDual
			} else {
				st.Mode = ModeSSE
			}
		case cfg.PollingEnabled && st.LastPollOK != nil:
			st.Mode = ModePolling
		default:
			st.Mode = ModeOffline
		}
		if !cfg.PollingEnabled && !cfg.SSEEnabled {
			st.NextPollAt = nil
		}
	})
}

// ServerSummary is the snapshot of the last /poll response, used by
// the Manual Sync UI. Counters mirror the api.PollSummary fields and
// the timestamps come from the local poll_state cache.
type ServerSummary struct {
	PendingDownload            int       `json:"pendingDownload"`
	CurrentlyDownloading       int       `json:"currentlyDownloading"`
	DownloadedToday            int       `json:"downloadedToday"`
	FailedToday                int       `json:"failedToday"`
	UnderDistributedSystemWide int       `json:"underDistributedSystemWide"`
	PendingHash                string    `json:"pendingHash"`
	LastPolledAt               time.Time `json:"lastPolledAt"`
	HasEverPolled              bool      `json:"hasEverPolled"`
}

// ServerSummary returns the last observed summary from /poll, plus
// when it was observed. Safe to call without an active poll — returns
// zero values until the first successful poll.
func (s *Service) ServerSummary() ServerSummary {
	out := ServerSummary{}
	out.PendingHash, _ = s.pollst.PendingHash()
	if raw, _ := s.pollst.LastSummaryJSON(); raw != "" {
		var sum api.PollSummary
		if err := json.Unmarshal([]byte(raw), &sum); err == nil {
			out.PendingDownload = sum.PendingDownload
			out.CurrentlyDownloading = sum.CurrentlyDownloading
			out.DownloadedToday = sum.DownloadedToday
			out.FailedToday = sum.FailedToday
			out.UnderDistributedSystemWide = sum.UnderDistributedSystemWide
		}
	}
	if ts, _ := s.pollst.LastPolledAt(); ts != "" {
		if t, err := time.Parse(time.RFC3339, ts); err == nil {
			out.LastPolledAt = t
			out.HasEverPolled = true
		}
	}
	return out
}

func (s *Service) setStatus(mutate func(st *Status)) {
	s.statusMu.Lock()
	mutate(&s.status)
	snapshot := s.status
	s.statusMu.Unlock()
	s.bus.Emit(events.TopicConnectionStatus, snapshot)
}

// recordErrorStatus applies the structured classification of `err` to
// the status and emits it. The caller decides the Mode (offline /
// polling / dual) since that depends on the other channel's state.
func (s *Service) recordErrorStatus(err error, modeMutator func(st *Status)) {
	c := api.Classify(err)
	now := time.Now()
	s.setStatus(func(st *Status) {
		st.LastError = err.Error()
		st.LastErrorCode = c.Code
		st.LastErrorReason = c.Reason
		st.LastErrorTitle = c.Title
		st.LastErrorHint = c.Hint
		st.LastErrorAt = &now
		if modeMutator != nil {
			modeMutator(st)
		}
	})
}

// clearErrorStatus wipes the last-error fields when a channel recovers.
func (s *Service) clearErrorStatus(modeMutator func(st *Status)) {
	s.setStatus(func(st *Status) {
		st.LastError = ""
		st.LastErrorCode = ""
		st.LastErrorReason = ""
		st.LastErrorTitle = ""
		st.LastErrorHint = ""
		st.LastErrorAt = nil
		if modeMutator != nil {
			modeMutator(st)
		}
	})
}

// ingestPending applies a fresh /pending-backups response: upsert each
// row into the queue, revoke local rows that are no longer in the
// authoritative set (the server's "you've been told" ledger handles
// dedup; here we just mirror state).
func (s *Service) ingestPending(resp api.PendingResponse) {
	for _, b := range resp.Backups {
		priority := storage.Priority(b.Priority)
		if priority == "" {
			priority = storage.PriorityNormal
		}
		item := storage.QueueItem{
			BackupID:        b.BackupID,
			ServerID:        b.ServerID,
			ServerName:      b.ServerName,
			ProjectLabel:    b.ProjectLabel,
			FileName:        b.FileName,
			FileSize:        b.FileSize,
			SHA256:          b.SHA256,
			Priority:        priority,
			CreatedAtRemote: b.CreatedAt,
			EnqueuedAt:      time.Now(),
		}
		if err := s.queue.Upsert(item); err != nil {
			s.log.Warn("queue upsert failed",
				zap.String("backupId", b.BackupID), zap.Error(err))
		}
	}
	s.bus.Emit(events.TopicQueueUpdated, struct {
		PendingHash string `json:"pendingHash"`
		Total       int    `json:"total"`
	}{resp.PendingHash, resp.TotalPending})
}

// ingestSSEBackup converts a BACKUP_READY event into a queue row.
//
// CreatedAtRemote is taken straight from the SSE payload — the
// canonical source-DB creation time used by the tiered retention
// classifier. When the field is missing (older Monitool builds that
// don't yet emit it) we leave the value as the zero Time; QueueRepo's
// Upsert coalesces zero values away on conflict, so a subsequent
// /pending-backups poll fills it in. The downloader's history insert
// path also has a final fallback to DownloadedAt for rows that finish
// before the poll catches up.
func (s *Service) ingestSSEBackup(ev api.SSEBackupReady) {
	priority := storage.Priority(ev.Priority)
	if priority == "" {
		priority = storage.PriorityNormal
	}
	item := storage.QueueItem{
		BackupID:        ev.BackupID,
		ServerID:        ev.ServerID,
		ServerName:      ev.ServerName,
		ProjectLabel:    ev.ProjectLabel,
		FileName:        ev.FileName,
		FileSize:        ev.FileSize,
		SHA256:          ev.SHA256,
		Priority:        priority,
		CreatedAtRemote: ev.CreatedAt,
		EnqueuedAt:      time.Now(),
	}
	if err := s.queue.Upsert(item); err != nil {
		s.log.Warn("sse queue upsert failed",
			zap.String("backupId", ev.BackupID), zap.Error(err))
		return
	}
	s.bus.Emit(events.TopicNotice, map[string]string{
		"level": "info",
		"title": "New backup available",
		"body":  ev.ServerName + " — " + ev.FileName,
	})
}

// ingestSSERevoke flips a queue row to `revoked`; reconcile cleans up.
func (s *Service) ingestSSERevoke(ev api.SSEBackupRevoked) {
	if err := s.queue.MarkRevoked(ev.BackupID); err != nil {
		s.log.Warn("queue mark revoked failed", zap.String("backupId", ev.BackupID), zap.Error(err))
	}
}

// jsonStr is a one-liner helper for log fields where we want the raw
// JSON of a small struct.
func jsonStr(v interface{}) string {
	b, _ := json.Marshal(v)
	return string(b)
}
