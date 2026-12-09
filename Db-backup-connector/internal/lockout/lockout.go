// Package lockout owns the on-disk record of an administrator-driven
// stop signal coming from Monitool. When the server replies 401 with a
// structured `reason` (INVALID_TOKEN / DEACTIVATED / REVOKED) the app
// layer writes a State here, stops every background loop, and routes
// the UI to a dedicated lockout screen.
//
// The state lives in a tiny JSON file (`lockout.json`) under the app
// data dir so it survives process restarts. As long as the file exists
// the connector boots straight into the lockout UI — no polling, no
// SSE, no auto-start work — even if the operator just clicked the desktop
// icon. This is exactly the "service auto-startup ko rokna" the new
// contract requires.
package lockout

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// Reason mirrors the documented server-side reasons. Kept as a string
// so we can pass it straight through to the UI without translating.
type Reason string

const (
	ReasonInvalidToken Reason = "INVALID_TOKEN"
	ReasonDeactivated  Reason = "DEACTIVATED"
	ReasonRevoked      Reason = "REVOKED"
)

// IsKnown reports whether the reason is one we ship UI for.
func (r Reason) IsKnown() bool {
	switch r {
	case ReasonInvalidToken, ReasonDeactivated, ReasonRevoked:
		return true
	}
	return false
}

// State is everything the UI needs to render the lockout screen.
// Persisted as JSON; backwards-compatible additions are safe (json
// unmarshalling ignores unknown fields).
type State struct {
	Reason      Reason    `json:"reason"`
	Message     string    `json:"message"`     // server-supplied user-facing message
	ServerTime  string    `json:"serverTime"`  // RFC3339 timestamp from the 401 body
	LockedAt    time.Time `json:"lockedAt"`    // when we observed the 401
	MonitoolURL string    `json:"monitoolUrl"` // remembered so the UI can show "Disconnected from <url>"
	CollectorID string    `json:"collectorId"` // remembered so support can quote it
	TokenWiped  bool      `json:"tokenWiped"`  // INVALID_TOKEN / REVOKED ⇒ creds removed
}

// Store is a thread-safe, file-backed lockout state holder.
type Store struct {
	mu      sync.RWMutex
	path    string
	current *State
}

// New opens (or creates) the store at `path`. The file is created lazily
// — a fresh install has no lockout.json at all, which Load reports as
// "not locked". Any read error other than "missing file" surfaces to
// the caller so an operator can investigate (e.g. corrupted JSON).
func New(path string) (*Store, error) {
	s := &Store{path: path}
	if err := s.reload(); err != nil {
		return nil, err
	}
	return s, nil
}

// Path returns the on-disk location of the lockout file. Useful for
// logging.
func (s *Store) Path() string { return s.path }

// Get returns a snapshot of the current state. Second return reports
// whether the connector is locked.
func (s *Store) Get() (State, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.current == nil {
		return State{}, false
	}
	return *s.current, true
}

// Locked is a convenience for the boot-time gate in app.Startup.
func (s *Store) Locked() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.current != nil
}

// Set replaces the current state and atomically writes it to disk. If
// the same reason is already on disk we still rewrite so the LockedAt /
// ServerTime fields stay fresh.
func (s *Store) Set(st State) error {
	if st.LockedAt.IsZero() {
		st.LockedAt = time.Now().UTC()
	}
	raw, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return fmt.Errorf("lockout: marshal: %w", err)
	}
	if err := os.MkdirAll(filepath.Dir(s.path), 0o755); err != nil {
		return fmt.Errorf("lockout: mkdir: %w", err)
	}
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return fmt.Errorf("lockout: write: %w", err)
	}
	if err := os.Rename(tmp, s.path); err != nil {
		return fmt.Errorf("lockout: rename: %w", err)
	}
	s.mu.Lock()
	copy := st
	s.current = &copy
	s.mu.Unlock()
	return nil
}

// Clear removes the lockout from memory and disk. Safe to call when no
// file exists.
func (s *Store) Clear() error {
	s.mu.Lock()
	s.current = nil
	s.mu.Unlock()
	if err := os.Remove(s.path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("lockout: remove: %w", err)
	}
	return nil
}

func (s *Store) reload() error {
	raw, err := os.ReadFile(s.path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			s.mu.Lock()
			s.current = nil
			s.mu.Unlock()
			return nil
		}
		return fmt.Errorf("lockout: read: %w", err)
	}
	var st State
	if err := json.Unmarshal(raw, &st); err != nil {
		return fmt.Errorf("lockout: parse %s: %w", s.path, err)
	}
	// A file with an unknown reason is treated as no lockout — protects
	// against forwards-compat surprises.
	if !st.Reason.IsKnown() {
		s.mu.Lock()
		s.current = nil
		s.mu.Unlock()
		return nil
	}
	s.mu.Lock()
	s.current = &st
	s.mu.Unlock()
	return nil
}
