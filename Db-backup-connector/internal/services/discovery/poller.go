package discovery

import (
	"context"
	"encoding/json"
	"math/rand"
	"time"

	"go.uber.org/zap"

	"github.com/dbbackuptool/collector/internal/api"
)

// sseOnlyPollInterval is the /poll cadence when background polling is
// turned off in settings (SSE-only mode). Push events are primary;
// this slower fallback catches anything SSE missed.
const sseOnlyPollInterval = 10 * time.Minute

// runPoller is the background polling loop. Cadence is taken from
// settings every tick so a Settings change takes effect immediately.
// On consecutive errors we exponentially back off — but never longer
// than 5 minutes, so reconnect-after-network-blink stays snappy.
//
// We intentionally do **not** send the `since` query parameter on the
// regular tick. The server uses `since` only to flip its `hasChanges`
// flag; by omitting it we always get the authoritative pendingHash and
// rely on a local hash comparison to decide whether to fetch the full
// pending list. This keeps the catch-up story simple — there is one
// source of truth (pendingHash) and no per-poll cursor drift.
//
// When Settings.PollingEnabled is false the loop keeps running at
// sseOnlyPollInterval (10 min) and still calls /poll when SSE is on.
// Toggling background polling back on resumes the faster user-configured
// interval on the next tick without restarting the service.
func (s *Service) runPoller(ctx context.Context) {
	defer s.log.Info("discovery: poller stopped")

	var consecutiveErr int
	// Kick once immediately on start so a fresh boot doesn't wait 2
	// minutes to find pending work.
	first := true

	for {
		if !first {
			cfg := s.getCfg()
			d := pollCadence(cfg, consecutiveErr)
			if cfg.PollingEnabled || cfg.SSEEnabled {
				next := time.Now().Add(d)
				s.setStatus(func(st *Status) { st.NextPollAt = &next })
			} else {
				s.setStatus(func(st *Status) { st.NextPollAt = nil })
			}

			select {
			case <-ctx.Done():
				return
			case <-time.After(d):
			}
		}
		first = false

		// Re-read settings after the wait so a flip from the UI takes
		// effect on the very next tick instead of one cycle later.
		if !s.getCfg().PollingEnabled {
			cfg := s.getCfg()
			if cfg.SSEEnabled {
				if err := s.tickPoll(ctx, false); err != nil {
					consecutiveErr++
					s.log.Warn("sse-only fallback poll failed", zap.Error(err))
					s.recordErrorStatus(err, func(st *Status) {
						if !st.SSEConnected {
							st.Mode = ModeOffline
						}
					})
				} else {
					consecutiveErr = 0
					now := time.Now()
					s.clearErrorStatus(func(st *Status) {
						st.LastPollOK = &now
						if st.SSEConnected {
							st.Mode = ModeSSE
						}
					})
				}
			}
			s.setStatus(func(st *Status) {
				if cfg.SSEEnabled {
					next := time.Now().Add(pollCadence(cfg, consecutiveErr))
					st.NextPollAt = &next
				} else {
					st.NextPollAt = nil
				}
				// Mode reflects what's actually running. With polling
				// off the badge is "SSE only" (when stream is alive)
				// or "offline" — never "Polling" or "SSE + Polling".
				if st.SSEConnected {
					st.Mode = ModeSSE
				} else if st.Mode == ModePolling {
					st.Mode = ModeOffline
				}
			})
			continue
		}

		if err := s.tickPoll(ctx, false); err != nil {
			consecutiveErr++
			s.log.Warn("poll error",
				zap.Int("consecutiveErr", consecutiveErr), zap.Error(err))
			s.recordErrorStatus(err, func(st *Status) {
				if !st.SSEConnected {
					st.Mode = ModeOffline
				}
			})
			continue
		}
		consecutiveErr = 0
		now := time.Now()
		s.clearErrorStatus(func(st *Status) {
			st.LastPollOK = &now
			if st.SSEConnected {
				// Polling just succeeded, so PollingEnabled must be
				// true — sseLiveMode resolves to "dual" here.
				st.Mode = s.sseLiveMode()
			} else {
				st.Mode = ModePolling
			}
		})
	}
}

// tickPoll does one /poll (without `since`) and conditionally fetches
// /pending-backups when either the pendingHash changed or `force` is
// true. The forced path is used by the UI's "Pull from server" button.
func (s *Service) tickPoll(ctx context.Context, force bool) error {
	resp, err := s.apic.Poll(ctx, "")
	if err != nil {
		return err
	}

	// Persist the summary + lastPolledAt so the Manual Sync UI has fresh
	// data even when nothing changed.
	s.persistSummary(resp)

	storedHash, _ := s.pollst.PendingHash()
	if !force && resp.PendingHash == storedHash {
		return nil
	}

	pending, err := s.apic.PendingBackups(ctx, 500)
	if err != nil {
		return err
	}
	s.ingestPending(pending)

	if err := s.pollst.SetPendingHash(resp.PendingHash); err != nil {
		s.log.Warn("persist pending hash failed", zap.Error(err))
	}
	if !resp.LastChangeAt.IsZero() {
		if err := s.pollst.SetLastChangeAt(resp.LastChangeAt.UTC().Format(time.RFC3339)); err != nil {
			s.log.Warn("persist lastChangeAt failed", zap.Error(err))
		}
	}
	return nil
}

// persistSummary records the latest poll response so the UI can render
// server-side counters between ticks. Errors are logged but never
// propagated — the summary is best-effort.
func (s *Service) persistSummary(resp api.PollResponse) {
	if raw, err := json.Marshal(resp.Summary); err == nil {
		if err := s.pollst.SetLastSummaryJSON(string(raw)); err != nil {
			s.log.Debug("persist summary failed", zap.Error(err))
		}
	}
	if err := s.pollst.SetLastPolledAt(time.Now().UTC().Format(time.RFC3339)); err != nil {
		s.log.Debug("persist lastPolledAt failed", zap.Error(err))
	}
}

// ForcePoll runs one poll cycle immediately and always re-fetches the
// pending list (ignores the hash). Wired to the UI's "Sync now" /
// "Pull pending" buttons.
func (s *Service) ForcePoll(ctx context.Context) error {
	return s.tickPoll(ctx, true)
}

// PollOnce returns the raw /poll response without touching local state.
// Useful for diagnostic UI panels.
func (s *Service) PollOnce(ctx context.Context) (api.PollResponse, error) {
	return s.apic.Poll(ctx, "")
}

func pollCadence(cfg Settings, consecutiveErr int) time.Duration {
	base := time.Duration(cfg.PollIntervalSeconds) * time.Second
	if !cfg.PollingEnabled {
		base = sseOnlyPollInterval
	}
	if consecutiveErr > 0 {
		return backoff(consecutiveErr, base)
	}
	return base
}

func backoff(n int, base time.Duration) time.Duration {
	if n <= 0 {
		return base
	}
	cap := 5 * time.Minute
	d := base
	for i := 0; i < n && d < cap; i++ {
		d *= 2
	}
	if d > cap {
		d = cap
	}
	jit := time.Duration(rand.Int63n(int64(d / 5)))
	return d - (d / 10) + jit
}
