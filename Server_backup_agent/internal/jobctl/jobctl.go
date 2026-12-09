// Package jobctl owns the single-flight guard that decides whether
// the agent can accept a new backup trigger from Monitool.
//
// The agent enforces "one job at a time" semantics: when /api/v1/health
// arrives with takeBackup=true, the HTTPS handler atomically tries to
// claim the slot. If claim fails the handler responds {status:"busy"}
// and Monitool's retry loop handles it.
package jobctl

import (
	"sync"
	"time"
)

// Controller tracks the currently-running job (if any).
type Controller struct {
	mu          sync.Mutex
	currentJob  string
	startedAt   time.Time
}

// New returns an idle Controller.
func New() *Controller { return &Controller{} }

// TryClaim attempts to mark the given jobID as the running job. Returns
// true on success and false if another job is already running.
func (c *Controller) TryClaim(jobID string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.currentJob != "" {
		return false
	}
	c.currentJob = jobID
	c.startedAt = time.Now()
	return true
}

// Release clears the current job slot. Safe to call even if no job is
// claimed.
func (c *Controller) Release() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.currentJob = ""
	c.startedAt = time.Time{}
}

// IsBusy reports whether a job is currently running.
func (c *Controller) IsBusy() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.currentJob != ""
}

// Current returns the jobID and start time of the running job, or
// ("", zero-time) if idle.
func (c *Controller) Current() (string, time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.currentJob, c.startedAt
}
