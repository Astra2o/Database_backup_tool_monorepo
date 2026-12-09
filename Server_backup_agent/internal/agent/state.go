// Runtime state file (PID + start time + config path).
//
// On startup, the running agent writes a small JSON file alongside the log
// file. The `status`, `stop`, `restart`, and `logs` commands all consult
// this file to find and inspect the running instance.
//
// The format is JSON for forward compatibility, but the reader still
// accepts a plain integer PID for backwards compatibility with older
// installations that wrote only the PID.
package agent

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"server-backup-agent/internal/config"
)

// State captures everything the helper commands need to know about a
// running agent process.
type State struct {
	PID        int       `json:"pid"`
	StartedAt  time.Time `json:"startedAt"`
	ConfigPath string    `json:"configPath,omitempty"`
	Version    string    `json:"version,omitempty"`
}

// StateFilePath returns the canonical path for the agent state file. It
// lives next to the log file so a single directory (defaults to
// `ek-backup-agent/`) contains all runtime artifacts.
func StateFilePath(cfg *config.Config) string {
	dir := filepath.Dir(cfg.LogFile)
	if dir == "" || dir == "." {
		dir = "ek-backup-agent"
	}
	return filepath.Join(dir, "agent.pid")
}

// WriteState persists the current process's state to disk.
func WriteState(cfg *config.Config, cfgPath, version string) error {
	path := StateFilePath(cfg)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	state := State{
		PID:        os.Getpid(),
		StartedAt:  time.Now().UTC(),
		ConfigPath: cfgPath,
		Version:    version,
	}
	data, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, data, 0o644)
}

// RemoveState deletes the state file (best effort, errors ignored).
func RemoveState(cfg *config.Config) {
	_ = os.Remove(StateFilePath(cfg))
}

// ReadState loads the state file. If the file contains only a plain
// integer (older format), a minimal State containing just the PID is
// returned so callers like `stop` still work.
func ReadState(cfg *config.Config) (*State, error) {
	data, err := os.ReadFile(StateFilePath(cfg))
	if err != nil {
		return nil, err
	}
	trimmed := strings.TrimSpace(string(data))

	var s State
	if jerr := json.Unmarshal([]byte(trimmed), &s); jerr == nil && s.PID > 0 {
		return &s, nil
	}

	pid, perr := strconv.Atoi(trimmed)
	if perr != nil {
		return nil, perr
	}
	return &State{PID: pid}, nil
}
