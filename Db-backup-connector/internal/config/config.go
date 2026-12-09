// Package config owns the on-disk config.json file and the in-memory
// Config struct. It is intentionally tiny: read on boot, written on
// "Save Settings" from the UI. Per-server overrides and runtime state
// live in SQLite, not here.
package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
)

// Config is the persisted, user-editable configuration for the
// connector. Every field is mirrored in the UI Settings screen.
type Config struct {
	// Server connection.
	MonitoolURL string `json:"monitoolUrl"`
	MachineName string `json:"machineName"`

	// Filesystem.
	DownloadPath string `json:"downloadPath"`

	// Runtime tuning.
	PollIntervalSeconds int  `json:"pollIntervalSeconds"`
	ParallelDownloads   int  `json:"parallelDownloads"`
	MaxAttempts         int  `json:"maxAttempts"`
	SSEEnabled          bool `json:"sseEnabled"`
	// PollingEnabled gates the fast background poll loop. When false the
	// connector stays in SSE-only mode and falls back to /poll every
	// 10 minutes (see discovery.sseOnlyPollInterval). Manual Sync, boot
	// catch-up, SSE-reconnect catch-up, daily housekeeping, retention
	// and reconcile sweeps are unaffected.
	PollingEnabled bool `json:"pollingEnabled"`

	// Retention. The connector applies a tiered policy per server:
	//
	//   1. Daily   — DefaultRetentionDays days back, every backup kept.
	//                Per-server overridable via server_overrides.retention_days.
	//   2. Weekly  — WeeklyRetentionCount Sunday slots beyond the daily
	//                window (one backup per past Sunday, classified by
	//                the actual DB-side backup creation date).
	//   3. Yearly  — YearlyRetentionSlots monthly-anchor snapshots
	//                spread across the last 12 months.
	//
	// Allowed dropdown values:
	//   * WeeklyRetentionCount  ∈ {4, 8, 12}
	//   * YearlyRetentionSlots  ∈ {12, 24, 36}
	// DefaultRetentionDays is a numeric input clamped to 1..30 — beyond
	// 30 the weekly tier already takes over so a longer daily window
	// adds no value.
	DefaultRetentionDays int `json:"defaultRetentionDays"`
	WeeklyRetentionCount int `json:"weeklyRetentionCount"`
	YearlyRetentionSlots int `json:"yearlyRetentionSlots"`
	// HistoryRetentionDays is how long a `history` row is kept AFTER its
	// backup file has already been purged from disk. It bounds the
	// growth of `collector.db` so the connector's own SQLite database
	// does not balloon over years of use.
	HistoryRetentionDays int `json:"historyRetentionDays"`
	MinFreeDiskGB        int `json:"minFreeDiskGB"`

	// Behaviour.
	AutoStartOnLogin      bool   `json:"autoStartOnLogin"`
	NotificationsEnabled  bool   `json:"notificationsEnabled"`
	CertPinSHA256         string `json:"certPinSha256"`
	OrganiseByServer      bool   `json:"organiseByServer"`
	VerifyChecksumOnReplay bool  `json:"verifyChecksumOnReplay"`

	// Diagnostic.
	DebugLogging bool `json:"debugLogging"`
}

// Defaults returns a Config pre-filled with sensible values for a
// fresh install. The download path argument is the fallback used when
// the user has not picked one yet (typically <appdata>/downloads).
func Defaults(defaultDownloadPath string) Config {
	host, _ := os.Hostname()
	return Config{
		MachineName:            host,
		DownloadPath:           defaultDownloadPath,
		PollIntervalSeconds:    120,
		ParallelDownloads:      2,
		MaxAttempts:            5,
		SSEEnabled:             true,
		PollingEnabled:         true,
		DefaultRetentionDays:   7,
		WeeklyRetentionCount:   4,
		YearlyRetentionSlots:   12,
		HistoryRetentionDays:   30,
		MinFreeDiskGB:          5,
		AutoStartOnLogin:       true,
		NotificationsEnabled:   true,
		OrganiseByServer:       true,
		VerifyChecksumOnReplay: false,
		DebugLogging:           false,
	}
}

// Store is a thread-safe wrapper around the config file on disk.
type Store struct {
	mu          sync.RWMutex
	path        string
	current     Config
	missingKeys map[string]bool
}

// Open loads the config file from `path`, creating it from defaults if
// it does not yet exist. Returns a Store ready for concurrent use.
func Open(path string, defaults Config) (*Store, error) {
	s := &Store{path: path, current: defaults}
	if err := s.load(); err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
		if err := s.save(); err != nil {
			return nil, err
		}
	}
	s.applyDefaults(defaults)
	return s, nil
}

func (s *Store) load() error {
	raw, err := os.ReadFile(s.path)
	if err != nil {
		return err
	}
	var c Config
	if err := json.Unmarshal(raw, &c); err != nil {
		return fmt.Errorf("config: parse %s: %w", s.path, err)
	}
	s.mu.Lock()
	s.current = c
	s.missingKeys = missingTopLevelKeys(raw)
	s.mu.Unlock()
	return nil
}

// missingTopLevelKeys returns the JSON keys NOT present at the top of
// `raw`. We use it to distinguish "field absent in older config file"
// from "field explicitly set to false / zero", which Go's json package
// cannot tell apart for booleans and numbers. applyDefaults uses this
// to fill in newly added bool fields without clobbering user choices.
func missingTopLevelKeys(raw []byte) map[string]bool {
	var generic map[string]json.RawMessage
	if err := json.Unmarshal(raw, &generic); err != nil {
		return nil
	}
	have := func(k string) bool { _, ok := generic[k]; return ok }
	missing := map[string]bool{}
	for _, k := range []string{"pollingEnabled", "weeklyRetentionCount", "yearlyRetentionSlots"} {
		if !have(k) {
			missing[k] = true
		}
	}
	return missing
}

// applyDefaults fills in zero-value fields after loading so that a
// partial file (older version) gets sensible defaults for new keys.
func (s *Store) applyDefaults(d Config) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c := s.current
	if c.MachineName == "" {
		c.MachineName = d.MachineName
	}
	if c.DownloadPath == "" {
		c.DownloadPath = d.DownloadPath
	}
	if c.PollIntervalSeconds <= 0 {
		c.PollIntervalSeconds = d.PollIntervalSeconds
	}
	if c.ParallelDownloads <= 0 {
		c.ParallelDownloads = d.ParallelDownloads
	}
	if c.MaxAttempts <= 0 {
		c.MaxAttempts = d.MaxAttempts
	}
	if c.DefaultRetentionDays <= 0 {
		c.DefaultRetentionDays = d.DefaultRetentionDays
	}
	// Legacy installs may have DefaultRetentionDays well above 30 (the
	// pre-tiered policy allowed up to 3650). Clamp silently so the UI
	// doesn't refuse to save unrelated fields just because a stale
	// retention value tripped Validate. The weekly + yearly tiers now
	// cover everything beyond 30 days.
	if c.DefaultRetentionDays > 30 {
		c.DefaultRetentionDays = 30
	}
	// Older config files (pre-tiered retention) won't carry these keys.
	// Use missingTopLevelKeys instead of "<= 0" so a user who deliberately
	// types 0 doesn't get silently overridden — but in practice 0 is not
	// a legal value (Validate enforces the dropdown set).
	if s.missingKeys["weeklyRetentionCount"] || c.WeeklyRetentionCount <= 0 {
		c.WeeklyRetentionCount = d.WeeklyRetentionCount
	}
	if s.missingKeys["yearlyRetentionSlots"] || c.YearlyRetentionSlots <= 0 {
		c.YearlyRetentionSlots = d.YearlyRetentionSlots
	}
	if c.HistoryRetentionDays <= 0 {
		c.HistoryRetentionDays = d.HistoryRetentionDays
	}
	if c.MinFreeDiskGB < 0 {
		c.MinFreeDiskGB = d.MinFreeDiskGB
	}
	if s.missingKeys["pollingEnabled"] {
		c.PollingEnabled = d.PollingEnabled
	}
	s.current = c
}

// Get returns a copy of the current config (safe to mutate by caller).
func (s *Store) Get() Config {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.current
}

// Update replaces the on-disk config with `c` (after Validate). The
// caller is responsible for restarting services that depend on changed
// fields (e.g. parallelism) — config.Store does not own services.
func (s *Store) Update(c Config) error {
	if err := Validate(c); err != nil {
		return err
	}
	s.mu.Lock()
	s.current = c
	s.mu.Unlock()
	return s.save()
}

// Patch applies an in-place mutation under the lock. Convenient for
// fields that don't make sense to expose to the UI (e.g. download
// path move when the operator picks a new folder).
func (s *Store) Patch(mutate func(c *Config)) error {
	s.mu.Lock()
	mutate(&s.current)
	c := s.current
	s.mu.Unlock()
	if err := Validate(c); err != nil {
		return err
	}
	return s.save()
}

func (s *Store) save() error {
	s.mu.RLock()
	c := s.current
	s.mu.RUnlock()

	if err := os.MkdirAll(filepath.Dir(s.path), 0o755); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(c, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, s.path)
}

// allowedWeeklyCounts and allowedYearlySlots mirror the dropdown
// values exposed by the Settings UI. Validate enforces the set so a
// hand-edited config file with a value like 7 does not silently break
// the classifier (which depends on YearlySlots being divisible by 12).
var (
	allowedWeeklyCounts = []int{4, 8, 12}
	allowedYearlySlots  = []int{12, 24, 36}
)

func isAllowed(v int, set []int) bool {
	for _, x := range set {
		if v == x {
			return true
		}
	}
	return false
}

// Validate enforces invariants that must hold at runtime; the UI also
// front-runs this for a faster error display.
func Validate(c Config) error {
	if c.PollIntervalSeconds < 30 || c.PollIntervalSeconds > 900 {
		return fmt.Errorf("pollIntervalSeconds must be 30..900")
	}
	if c.ParallelDownloads < 1 || c.ParallelDownloads > 6 {
		return fmt.Errorf("parallelDownloads must be 1..6")
	}
	if c.MaxAttempts < 1 || c.MaxAttempts > 20 {
		return fmt.Errorf("maxAttempts must be 1..20")
	}
	if c.DefaultRetentionDays < 1 || c.DefaultRetentionDays > 30 {
		return fmt.Errorf("defaultRetentionDays must be 1..30 (the daily-tier window; the weekly tier covers older backups)")
	}
	if !isAllowed(c.WeeklyRetentionCount, allowedWeeklyCounts) {
		return fmt.Errorf("weeklyRetentionCount must be one of 4, 8, 12")
	}
	if !isAllowed(c.YearlyRetentionSlots, allowedYearlySlots) {
		return fmt.Errorf("yearlyRetentionSlots must be one of 12, 24, 36")
	}
	if c.HistoryRetentionDays < 1 || c.HistoryRetentionDays > 3650 {
		return fmt.Errorf("historyRetentionDays must be 1..3650")
	}
	if c.MinFreeDiskGB < 0 {
		return fmt.Errorf("minFreeDiskGB must be >= 0")
	}
	if c.DownloadPath == "" {
		return fmt.Errorf("downloadPath is required")
	}
	return nil
}
