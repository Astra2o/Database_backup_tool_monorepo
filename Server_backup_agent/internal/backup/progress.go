package backup

import (
	"context"

	"server-backup-agent/internal/api"
	"server-backup-agent/internal/joblog"
	"server-backup-agent/internal/logger"
)

// Progress states match the enum on the Monitool /api/agent/progress
// endpoint. Keep these strings in sync with the dashboard.
//
// `local_ready` is informational only — the authoritative transition
// to that state happens server-side when Monitool receives the
// `POST /api/agent/backup-ready` notification (Phase E).
const (
	StateQueued      = "queued"
	StateConnecting  = "connecting"
	StateDumping     = "dumping"
	StateCompressing = "compressing"
	StateLocalReady  = "local_ready"
	StateUploading   = "uploading"
	StateDone        = "done"
	StateError       = "error"
)

// Reporter is implemented by anything that can push job progress to
// Monitool. The agent provides one wrapping its api.Client; tests can
// inject a no-op.
type Reporter interface {
	Report(ctx context.Context, state, current, message string, percent *int)
}

// APIReporter sends progress updates over the Monitool agent API.
//
// JobLog is optional. When set, every failed `/api/agent/progress`
// call appends a non-fatal LastError to the durable record so
// Phase F's reconcile pull can show "agent has tried 6 times,
// Monitool 502s every time" on the dashboard. Successful reports
// clear any previous transient error on the same endpoint.
type APIReporter struct {
	Client *api.Client
	JobID  string
	JobLog *joblog.Store
}

// Report posts a single ProgressRequest. Failures are logged but do not
// bubble up — progress reporting must never block the backup itself.
func (r *APIReporter) Report(ctx context.Context, state, current, message string, percent *int) {
	if r == nil || r.Client == nil || r.JobID == "" {
		return
	}
	err := r.Client.SendProgress(ctx, api.ProgressRequest{
		JobID:   r.JobID,
		State:   state,
		Percent: percent,
		Current: current,
		Message: message,
	})
	if err != nil {
		logger.Warn("Progress report failed (state=%s, job=%s): %v", state, r.JobID, err)
		if r.JobLog != nil {
			if code, status, msg, ok := joblog.ClassifyMonitoolErr(err); ok {
				if rerr := r.JobLog.RecordTransientError(r.JobID,
					code, "/api/agent/progress", status, msg); rerr != nil {
					logger.Warn("Could not record transient progress error in job log: %v", rerr)
				}
			}
		}
		return
	}
	// Successful progress report — drop any stale transient error
	// on this record so the dashboard stops showing a retry counter
	// once the agent recovers connectivity. ClearError preserves
	// fatal LastErrors so a recovered transient never overwrites a
	// real terminal failure on the way out.
	if r.JobLog != nil {
		if cerr := r.JobLog.ClearError(r.JobID); cerr != nil {
			logger.Warn("Could not clear transient error after successful progress report: %v", cerr)
		}
	}
}

// NopReporter discards all progress updates.
type NopReporter struct{}

func (NopReporter) Report(ctx context.Context, state, current, message string, percent *int) {}

// Pct is a small helper for callers that want to pass a *int by value.
func Pct(p int) *int { return &p }
