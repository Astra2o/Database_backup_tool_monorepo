package discovery

import (
	"context"
	"math/rand"
	"time"

	"go.uber.org/zap"

	"github.com/dbbackuptool/collector/internal/api"
)

// runSSE keeps a persistent SSE connection alive with backoff. The
// loop never returns until ctx is cancelled.
//
// A successful re-connect (failures > 0 from the previous attempt)
// triggers a one-shot catch-up /poll via the adapter's OnConnect. This
// closes the gap of events that the server emitted while the stream
// was down — critical when background polling is disabled, otherwise
// any backup created during the outage stays invisible until the next
// manual Sync.
func (s *Service) runSSE(ctx context.Context) {
	defer s.log.Info("discovery: sse loop stopped")

	adapter := &sseAdapter{svc: s, ctx: ctx}
	var failures int
	for {
		adapter.isReconnect = failures > 0
		err := s.apic.StreamEvents(ctx, adapter)
		if ctx.Err() != nil {
			return
		}

		failures++
		pollingEnabled := s.getCfg().PollingEnabled
		modeMutator := func(st *Status) {
			st.SSEConnected = false
			if failures >= 3 {
				if pollingEnabled && st.LastPollOK != nil {
					st.Mode = ModePolling
				} else {
					st.Mode = ModeOffline
				}
			}
		}
		if err != nil {
			// Only overwrite LastError if the poller hasn't already
			// recorded a more specific one for the same tick.
			s.recordErrorStatus(err, modeMutator)
		} else {
			s.setStatus(modeMutator)
		}
		s.log.Warn("sse disconnected",
			zap.Int("failures", failures), zap.Error(err))

		// Wait 5s + jitter for the first 2 failures, 60s after that.
		var d time.Duration
		switch {
		case failures < 3:
			d = 5*time.Second + jitter(2*time.Second)
		default:
			d = 60*time.Second + jitter(15*time.Second)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(d):
		}
	}
}

// sseAdapter forwards parsed SSE events into the Service methods.
// `ctx` is the discovery service's run context — used for the catch-up
// poll spawned on re-connect so it gets cancelled if the service stops.
// `isReconnect` is set by runSSE before each StreamEvents attempt and
// is true iff the previous attempt failed; we use it to decide whether
// to fire the catch-up.
type sseAdapter struct {
	svc         *Service
	ctx         context.Context
	isReconnect bool
}

func (a *sseAdapter) OnConnect(ev api.SSEConnected) {
	mode := a.svc.sseLiveMode()
	a.svc.clearErrorStatus(func(st *Status) {
		st.SSEConnected = true
		st.Mode = mode
	})
	a.svc.log.Info("sse connected",
		zap.String("collectorId", ev.CollectorID), zap.Time("serverTime", ev.ServerTime))

	if a.isReconnect {
		// Catch-up runs regardless of the PollingEnabled toggle — it's
		// a recovery action, not periodic background polling. We
		// fire-and-forget in a goroutine so the SSE read loop is not
		// blocked by the HTTP round-trip(s).
		//
		// When an App-level catchUp hook is wired it does the full
		// recovery (ForcePoll + serversync.Refresh); otherwise we fall
		// back to a plain ForcePoll so the discovery package stays
		// usable in isolation (and in tests).
		a.svc.log.Info("sse reconnected after outage, running catch-up")
		go func() {
			if a.svc.catchUp != nil {
				a.svc.catchUp(a.ctx)
				return
			}
			if err := a.svc.ForcePoll(a.ctx); err != nil {
				a.svc.log.Warn("sse reconnect catch-up poll failed", zap.Error(err))
			}
		}()
	}
}

func (a *sseAdapter) OnBackupReady(ev api.SSEBackupReady) {
	a.svc.log.Info("sse: BACKUP_READY",
		zap.String("backupId", ev.BackupID), zap.String("server", ev.ServerName))
	a.svc.ingestSSEBackup(ev)
}

func (a *sseAdapter) OnBackupRevoked(ev api.SSEBackupRevoked) {
	a.svc.log.Info("sse: BACKUP_REVOKED",
		zap.String("backupId", ev.BackupID), zap.String("reason", ev.Reason))
	a.svc.ingestSSERevoke(ev)
}

func (a *sseAdapter) OnKeepalive() {}
func (a *sseAdapter) OnUnknownEvent(eventType, data string) {
	a.svc.log.Warn("sse: unknown event type",
		zap.String("event", eventType),
		zap.String("data", data))
}
func (a *sseAdapter) OnError(err error) {
	a.svc.log.Warn("sse: handler error", zap.Error(err))
}

func jitter(max time.Duration) time.Duration {
	if max <= 0 {
		return 0
	}
	return time.Duration(rand.Int63n(int64(max)))
}
