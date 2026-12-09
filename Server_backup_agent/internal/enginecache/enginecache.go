// Package enginecache persists the agent's local engines configuration
// snapshot to disk. The cache is the source of truth for backup runs in
// Phase A (the /api/v1/health trigger no longer carries engines inline).
//
// It is seeded by:
//
//   - GET  /api/agent/engines               (agent → monitool, on startup)
//   - POST /api/v1/engines/update           (monitool → agent, Phase B push)
//
// All operations are safe for concurrent use.
package enginecache

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"time"

	"server-backup-agent/internal/api"
	agenterrors "server-backup-agent/internal/errors"
	"server-backup-agent/internal/logger"
)

// Snapshot is the on-disk representation of the engines cache.
type Snapshot struct {
	Engines   []api.EngineConfig `json:"engines"`
	UpdatedAt time.Time          `json:"updated_at"`
}

// Cache is a thread-safe in-memory copy backed by a JSON file on disk.
type Cache struct {
	path string
	mu   sync.RWMutex
	snap Snapshot
}

// New constructs a Cache rooted at the given file path. It does not
// touch the disk until Load or Replace is called.
func New(path string) *Cache {
	return &Cache{path: path}
}

// Load reads the cache file from disk. A missing file is not an error —
// it just means the cache is empty until the agent fetches engines.
func (c *Cache) Load() error {
	const op = "enginecache.Load"

	data, err := os.ReadFile(c.path)
	if err != nil {
		if os.IsNotExist(err) {
			c.mu.Lock()
			c.snap = Snapshot{}
			c.mu.Unlock()
			return nil
		}
		return agenterrors.New(agenterrors.CodeEngineCacheLoad, op,
			"failed to read engines cache file", err)
	}

	var snap Snapshot
	if err := json.Unmarshal(data, &snap); err != nil {
		return agenterrors.New(agenterrors.CodeEngineCacheLoad, op,
			"failed to parse engines cache JSON", err)
	}

	c.mu.Lock()
	c.snap = snap
	c.mu.Unlock()
	return nil
}

// Replace atomically swaps the cached engines and persists to disk.
//
// Invalid engines (missing host, port, username, etc.) are still cached so
// that a later partial fix from Monitool doesn't have to re-push
// everything — but each one is logged immediately so the operator can
// see the problem before the next backup window. The actual skip
// happens per-engine in the backup executor.
func (c *Cache) Replace(engines []api.EngineConfig) error {
	const op = "enginecache.Replace"

	if engines == nil {
		engines = []api.EngineConfig{}
	}

	for i, eng := range engines {
		if err := eng.Validate(); err != nil {
			logger.Warn("Engines push: entry %d (%s) is invalid and will be skipped at backup time: %v",
				i, eng.Label(), err)
		}
	}

	snap := Snapshot{
		Engines:   engines,
		UpdatedAt: time.Now().UTC(),
	}

	if err := c.writeAtomic(snap); err != nil {
		return agenterrors.New(agenterrors.CodeEngineCacheSave, op,
			"failed to write engines cache", err)
	}

	c.mu.Lock()
	c.snap = snap
	c.mu.Unlock()
	return nil
}

// Get returns a copy of the currently cached engines.
func (c *Cache) Get() []api.EngineConfig {
	c.mu.RLock()
	defer c.mu.RUnlock()
	out := make([]api.EngineConfig, len(c.snap.Engines))
	copy(out, c.snap.Engines)
	return out
}

// UpdatedAt returns the timestamp of the last successful Replace.
func (c *Cache) UpdatedAt() time.Time {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.snap.UpdatedAt
}

// IsEmpty reports whether the cache currently has zero engines.
func (c *Cache) IsEmpty() bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return len(c.snap.Engines) == 0
}

// writeAtomic writes the snapshot to a sibling tmp file and renames over
// the destination so partial writes can never corrupt the cache.
func (c *Cache) writeAtomic(snap Snapshot) error {
	dir := filepath.Dir(c.path)
	if dir != "" && dir != "." {
		if err := os.MkdirAll(dir, 0755); err != nil {
			return err
		}
	}

	tmp, err := os.CreateTemp(dir, ".engines-*.json.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	enc := json.NewEncoder(tmp)
	enc.SetIndent("", "  ")
	if encErr := enc.Encode(snap); encErr != nil {
		tmp.Close()
		os.Remove(tmpPath)
		return encErr
	}
	if syncErr := tmp.Sync(); syncErr != nil {
		tmp.Close()
		os.Remove(tmpPath)
		return syncErr
	}
	if closeErr := tmp.Close(); closeErr != nil {
		os.Remove(tmpPath)
		return closeErr
	}
	return os.Rename(tmpPath, c.path)
}
