// Package config handles loading, validating, and persisting the agent
// configuration.
//
// Phase A (push model) configuration:
//
//   - The agent runs its own HTTPS server with a self-signed TLS cert.
//     The cert / private key paths live in TLSCertFile / TLSKeyFile.
//   - Monitool authenticates inbound calls with a bearer token stored in
//     MonitoolSecretFile (32-byte hex, received once during registration).
//   - The agent authenticates outbound calls with a long-lived JWT stored
//     in TokenFile.
//   - Engines no longer ride on the trigger payload — they are pushed to
//     the agent and cached in EnginesCacheFile.
package config

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"server-backup-agent/internal/diskinfo"
	agenterrors "server-backup-agent/internal/errors"
)

// toolPathSaveMu serializes auto-save writes triggered by
// RememberToolPath. The agent has a single Config in process, but
// multiple engine probe goroutines can call RememberToolPath
// concurrently — this mutex prevents interleaved partial writes.
var toolPathSaveMu sync.Mutex

// ToolPathEntry is a single resolved tool location persisted to disk.
// Keyed by group ("mysql" | "postgres" | "mongo") inside Config.ToolPaths.
type ToolPathEntry struct {
	Dir            string    `json:"dir"`
	Version        string    `json:"version,omitempty"`
	DiscoveredVia  string    `json:"discoveredVia,omitempty"`
	LastVerifiedAt time.Time `json:"lastVerifiedAt,omitempty"`
	Source         string    `json:"source,omitempty"` // auto | manual | monitool
	Locked         bool      `json:"locked,omitempty"`
}

// Config holds all agent configuration options.
//
// Legacy fields (PollIntervalSeconds, HeartbeatIntervalSeconds) are still
// parsed from disk for backwards-compatible config files but are no
// longer used at runtime — Phase A is fully push-driven.
type Config struct {
	MonitoolURL string `json:"monitool_url"`
	AgentID     string `json:"agent_id,omitempty"`
	Hostname    string `json:"hostname,omitempty"`

	// HTTPS server bind options
	ListenPort   int    `json:"listen_port"`
	ListenAddr   string `json:"listen_addr,omitempty"`   // bind interface, default "0.0.0.0"
	EndpointHost string `json:"endpoint_host,omitempty"` // optional override; otherwise whoami result is used

	// Credentials & TLS material
	TokenFile          string `json:"token_file"`
	MonitoolSecretFile string `json:"monitool_secret_file"`
	TLSCertFile        string `json:"tls_cert_file"`
	TLSKeyFile         string `json:"tls_key_file"`

	// Local engines cache (push target for Monitool config syncs)
	EnginesCacheFile string `json:"engines_cache_file"`

	// Upload tuning
	ChunkSizeBytes int64 `json:"chunk_size_bytes"`

	// Filesystem layout
	TempBackupDir string `json:"temp_backup_dir"`
	LogFile       string `json:"log_file"`
	LogLevel      string `json:"log_level"`

	// Tool path cache — keyed by group ("mysql"|"postgres"|"mongo").
	// Populated by the resolver on successful discovery and re-read as
	// the Tier 0a fast-path on subsequent probe / dump runs.
	ToolPaths map[string]ToolPathEntry `json:"tool_paths,omitempty"`

	// ── Deprecated, kept only for backwards-compatible JSON parsing ──
	PollIntervalSeconds      int `json:"poll_interval_seconds,omitempty"`
	HeartbeatIntervalSeconds int `json:"heartbeat_interval_seconds,omitempty"`

	// path is the filesystem location this Config was loaded from. Set
	// by Load(); used by RememberToolPath to persist tool path
	// discoveries back to the same file. Lower-case so encoding/json
	// skips it during marshalling.
	path string
}

// Defaults
const (
	DefaultConfigFile        = "config.json"
	DefaultListenPort        = 8443
	DefaultListenAddr        = "0.0.0.0"
	DefaultTokenFile         = "ek-backup-agent/.agent_token"
	DefaultMonitoolSecretFile = "ek-backup-agent/.monitool_secret"
	DefaultTLSCertFile       = "ek-backup-agent/agent.crt"
	DefaultTLSKeyFile        = "ek-backup-agent/agent.key"
	DefaultEnginesCacheFile  = "ek-backup-agent/engines.json"
	DefaultChunkSize         = 10 * 1024 * 1024
	DefaultTempBackupDir     = "ek-backup-agent/temp_backups"
	DefaultLogFile           = "ek-backup-agent/agent.log"
	DefaultLogLevel          = "info"
)

// NewDefault returns a Config with all sensible defaults applied.
func NewDefault() *Config {
	return &Config{
		ListenPort:         DefaultListenPort,
		ListenAddr:         DefaultListenAddr,
		TokenFile:          DefaultTokenFile,
		MonitoolSecretFile: DefaultMonitoolSecretFile,
		TLSCertFile:        DefaultTLSCertFile,
		TLSKeyFile:         DefaultTLSKeyFile,
		EnginesCacheFile:   DefaultEnginesCacheFile,
		ChunkSizeBytes:     DefaultChunkSize,
		TempBackupDir:      DefaultTempBackupDir,
		LogFile:            DefaultLogFile,
		LogLevel:           DefaultLogLevel,
	}
}

// Load reads a configuration from a JSON file, merging with defaults.
// If the file does not exist, defaults are returned (no error).
func Load(configPath string) (*Config, error) {
	const op = "config.Load"
	cfg := NewDefault()
	cfg.path = configPath

	data, err := os.ReadFile(configPath)
	if err != nil {
		if os.IsNotExist(err) {
			return cfg, nil
		}
		return nil, agenterrors.New(agenterrors.CodeConfigLoad, op, "failed to read config file", err)
	}

	if err := json.Unmarshal(data, cfg); err != nil {
		return nil, agenterrors.New(agenterrors.CodeConfigLoad, op, "failed to parse config JSON", err)
	}

	cfg.applyDefaults()
	cfg.path = configPath

	// Resolve any relative file paths against the config file's directory.
	// This decouples the agent from its current working directory — service
	// units, cron jobs, and one-liner installers can launch the binary
	// from anywhere and still find tokens / certs / logs next to the
	// config that originally declared them.
	if absConfig, err := filepath.Abs(configPath); err == nil {
		cfg.resolveRelativePaths(filepath.Dir(absConfig))
	}

	return cfg, nil
}

// pathFields returns pointers to every Config field that holds a
// filesystem path subject to the load-side resolution and the save-side
// relativization. Centralizing the list here keeps Load() and Save()
// in lock-step when new path fields are added.
func (c *Config) pathFields() []*string {
	return []*string{
		&c.TokenFile,
		&c.MonitoolSecretFile,
		&c.TLSCertFile,
		&c.TLSKeyFile,
		&c.EnginesCacheFile,
		&c.TempBackupDir,
		&c.LogFile,
	}
}

// resolveRelativePaths converts every relative path field on the
// Config into an absolute path rooted at baseDir. Absolute fields are
// left untouched. Called by Load() right after applyDefaults().
func (c *Config) resolveRelativePaths(baseDir string) {
	for _, f := range c.pathFields() {
		if *f == "" || filepath.IsAbs(*f) {
			continue
		}
		*f = filepath.Join(baseDir, *f)
	}
}

// relativizePathsInPlace converts absolute path fields back to a form
// relative to baseDir when they still live inside that tree. Paths
// outside the tree (e.g. /var/log/agent.log when the config sits in
// /etc/) and already-relative paths are preserved as-is.
//
// The point is symmetry: Load() turns "ek-backup-agent/agent.log"
// into "/var/lib/ekbak/ek-backup-agent/agent.log" in memory; Save()
// must turn it back into "ek-backup-agent/agent.log" on disk so the
// on-disk config stays portable across hosts.
func (c *Config) relativizePathsInPlace(baseDir string) {
	for _, f := range c.pathFields() {
		if *f == "" || !filepath.IsAbs(*f) {
			continue
		}
		rel, err := filepath.Rel(baseDir, *f)
		if err != nil {
			continue
		}
		// filepath.Rel returns paths starting with ".." when the target
		// escapes baseDir. Preserve the absolute form in that case so the
		// reader doesn't accidentally relocate the file by moving the config.
		if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			continue
		}
		*f = filepath.ToSlash(rel)
	}
}

// Save writes the config to a JSON file, omitting deprecated fields.
func Save(configPath string, cfg *Config) error {
	const op = "config.Save"

	dir := filepath.Dir(configPath)
	if dir != "" && dir != "." {
		if err := os.MkdirAll(dir, 0755); err != nil {
			return agenterrors.New(agenterrors.CodeConfigLoad, op, "failed to create config directory", err)
		}
	}

	// Clear deprecated fields before writing so the on-disk file stays clean.
	out := *cfg
	out.PollIntervalSeconds = 0
	out.HeartbeatIntervalSeconds = 0

	// Mirror the Load() resolution: if any in-memory path lives inside
	// the config file's directory, write it back as a relative path so
	// the on-disk file remains portable.
	if absConfig, err := filepath.Abs(configPath); err == nil {
		out.relativizePathsInPlace(filepath.Dir(absConfig))
	}

	data, err := json.MarshalIndent(&out, "", "  ")
	if err != nil {
		return agenterrors.New(agenterrors.CodeConfigLoad, op, "failed to serialize config", err)
	}

	if err := os.WriteFile(configPath, data, 0644); err != nil {
		return agenterrors.New(agenterrors.CodeConfigLoad, op, "failed to write config file", err)
	}

	return nil
}

// Validate checks that required fields are present and values are sane.
func (c *Config) Validate() error {
	const op = "config.Validate"

	if c.MonitoolURL == "" {
		return agenterrors.New(agenterrors.CodeConfigValidate, op,
			"monitool_url is required — run 'agent register' or set it in config.json", nil)
	}
	if c.ChunkSizeBytes < 1024 {
		return agenterrors.New(agenterrors.CodeConfigValidate, op,
			"chunk_size_bytes must be at least 1024 (1 KB)", nil)
	}
	if c.ListenPort <= 0 || c.ListenPort > 65535 {
		return agenterrors.New(agenterrors.CodeConfigValidate, op,
			"listen_port must be between 1 and 65535", nil)
	}
	return nil
}

// ── Tool paths (per-group resolved binary locations) ─────────────────────────

// LookupToolPath returns the cached entry for a tool group ("mysql",
// "postgres", "mongo") and a found flag. Safe for concurrent use.
func (c *Config) LookupToolPath(group string) (ToolPathEntry, bool) {
	if c == nil || c.ToolPaths == nil {
		return ToolPathEntry{}, false
	}
	entry, ok := c.ToolPaths[group]
	return entry, ok
}

// RememberToolPath persists a freshly-discovered binary directory for a
// tool group. The entry is stored in the in-memory Config and written
// back to disk so the next process boot starts on the Tier 0a fast
// path. Returns true when something actually changed and was written.
//
// Safe for concurrent callers — engine probes are run in parallel.
func (c *Config) RememberToolPath(group, dir, version, via, source string) bool {
	if c == nil || strings.TrimSpace(group) == "" || strings.TrimSpace(dir) == "" {
		return false
	}

	toolPathSaveMu.Lock()
	defer toolPathSaveMu.Unlock()

	if c.ToolPaths == nil {
		c.ToolPaths = map[string]ToolPathEntry{}
	}

	prev, hadPrev := c.ToolPaths[group]
	if hadPrev && prev.Dir == dir && prev.Version == version && prev.DiscoveredVia == via && prev.Source == source {
		// Refresh LastVerifiedAt only — no on-disk content actually
		// changed, so skip the write to avoid log spam.
		prev.LastVerifiedAt = time.Now().UTC()
		c.ToolPaths[group] = prev
		return false
	}

	entry := ToolPathEntry{
		Dir:            dir,
		Version:        version,
		DiscoveredVia:  via,
		LastVerifiedAt: time.Now().UTC(),
		Source:         source,
	}
	if hadPrev {
		entry.Locked = prev.Locked
	}
	c.ToolPaths[group] = entry

	if c.path == "" {
		// Config was constructed in-memory (tests, NewDefault). Skip
		// disk write — caller is responsible for persistence.
		return true
	}

	if err := Save(c.path, c); err != nil {
		// Best-effort persistence: don't return errors up the resolver
		// stack just because a write failed. The in-memory cache is
		// still updated, so the running agent benefits this session.
		fmt.Fprintf(os.Stderr, "warning: failed to persist tool path for %q: %v\n", group, err)
	}
	return true
}

// ForgetToolPath removes a tool group entry (used when a saved path
// stops working and the resolver chose a fresh location).
func (c *Config) ForgetToolPath(group string) {
	if c == nil || c.ToolPaths == nil {
		return
	}
	toolPathSaveMu.Lock()
	defer toolPathSaveMu.Unlock()
	delete(c.ToolPaths, group)
	if c.path != "" {
		_ = Save(c.path, c)
	}
}

// ── Token (agent → monitool JWT) ─────────────────────────────────────────────

func (c *Config) LoadToken() (string, error) {
	const op = "config.LoadToken"
	data, err := os.ReadFile(c.TokenFile)
	if err != nil {
		if os.IsNotExist(err) {
			return "", agenterrors.New(agenterrors.CodeTokenMissing, op,
				fmt.Sprintf("token file '%s' not found — please register the agent first", c.TokenFile), err)
		}
		return "", agenterrors.New(agenterrors.CodeTokenMissing, op, "failed to read token file", err)
	}
	token := strings.TrimSpace(string(data))
	if token == "" {
		return "", agenterrors.New(agenterrors.CodeTokenMissing, op, "token file is empty", nil)
	}
	return token, nil
}

func (c *Config) SaveToken(token string) error {
	const op = "config.SaveToken"
	if err := ensureDir(c.TokenFile); err != nil {
		return agenterrors.New(agenterrors.CodeTokenSave, op, "failed to create token directory", err)
	}
	if err := os.WriteFile(c.TokenFile, []byte(token), 0600); err != nil {
		return agenterrors.New(agenterrors.CodeTokenSave, op, "failed to write token file", err)
	}
	return nil
}

func (c *Config) HasToken() bool {
	data, err := os.ReadFile(c.TokenFile)
	if err != nil {
		return false
	}
	return len(strings.TrimSpace(string(data))) > 0
}

// ── Monitool secret (monitool → agent bearer) ────────────────────────────────

func (c *Config) LoadMonitoolSecret() (string, error) {
	const op = "config.LoadMonitoolSecret"
	data, err := os.ReadFile(c.MonitoolSecretFile)
	if err != nil {
		if os.IsNotExist(err) {
			return "", agenterrors.New(agenterrors.CodeSecretMissing, op,
				fmt.Sprintf("monitool secret file '%s' not found — please re-register the agent", c.MonitoolSecretFile), err)
		}
		return "", agenterrors.New(agenterrors.CodeSecretMissing, op, "failed to read monitool secret file", err)
	}
	secret := strings.TrimSpace(string(data))
	if secret == "" {
		return "", agenterrors.New(agenterrors.CodeSecretMissing, op, "monitool secret file is empty", nil)
	}
	return secret, nil
}

func (c *Config) SaveMonitoolSecret(secret string) error {
	const op = "config.SaveMonitoolSecret"
	if err := ensureDir(c.MonitoolSecretFile); err != nil {
		return agenterrors.New(agenterrors.CodeSecretSave, op, "failed to create secret directory", err)
	}
	if err := os.WriteFile(c.MonitoolSecretFile, []byte(secret), 0600); err != nil {
		return agenterrors.New(agenterrors.CodeSecretSave, op, "failed to write monitool secret file", err)
	}
	return nil
}

func (c *Config) HasMonitoolSecret() bool {
	data, err := os.ReadFile(c.MonitoolSecretFile)
	if err != nil {
		return false
	}
	return len(strings.TrimSpace(string(data))) > 0
}

// ── First-time interactive registration prompt ───────────────────────────────

func PromptRegistration() (url string, key string, err error) {
	const op = "config.PromptRegistration"

	reader := bufio.NewReader(os.Stdin)

	fmt.Println()
	fmt.Println("╔══════════════════════════════════════════════════════════════╗")
	fmt.Println("║              ekbak — First-Time Setup                       ║")
	fmt.Println("╠══════════════════════════════════════════════════════════════╣")
	fmt.Println("║  No agent token found. Let's register this agent.           ║")
	fmt.Println("║  You'll need:                                                ║")
	fmt.Println("║    1. Your Monitool dashboard URL                            ║")
	fmt.Println("║    2. An activation key (generated from the dashboard)       ║")
	fmt.Println("╚══════════════════════════════════════════════════════════════╝")
	fmt.Println()

	fmt.Print("  Enter Monitool URL (e.g. https://monitool.example.com): ")
	urlInput, err := reader.ReadString('\n')
	if err != nil {
		return "", "", agenterrors.New(agenterrors.CodeRegisterInput, op, "failed to read URL input", err)
	}
	url = strings.TrimRight(strings.TrimSpace(urlInput), "/")
	if url == "" {
		return "", "", agenterrors.New(agenterrors.CodeRegisterInput, op, "Monitool URL cannot be empty", nil)
	}

	fmt.Print("  Enter Activation Key (e.g. AGENT-A1B2-C3D4-E5F6): ")
	keyInput, err := reader.ReadString('\n')
	if err != nil {
		return "", "", agenterrors.New(agenterrors.CodeRegisterInput, op, "failed to read activation key input", err)
	}
	key = strings.TrimSpace(keyInput)
	if key == "" {
		return "", "", agenterrors.New(agenterrors.CodeRegisterInput, op, "activation key cannot be empty", nil)
	}

	fmt.Println()
	return url, key, nil
}

// PromptConfigMenu presents an interactive menu for editing settings.
func PromptConfigMenu(cfg *Config, cfgPath string) error {
	const op = "config.PromptConfigMenu"

	reader := bufio.NewReader(os.Stdin)
	original := *cfg

	for {
		fmt.Println()
		fmt.Println("╔══════════════════════════════════════════════════════════════╗")
		fmt.Println("║              ekbak — Configuration Editor                   ║")
		fmt.Println("╚══════════════════════════════════════════════════════════════╝")
		fmt.Println()
		fmt.Println("  Config file:", cfgPath)
		fmt.Println()
		fmt.Println("  Current Configuration:")
		fmt.Printf("    1) Monitool URL              : %s\n", cfg.MonitoolURL)
		fmt.Printf("    2) Listen Port (HTTPS)       : %d\n", cfg.ListenPort)
		fmt.Printf("    3) Listen Address (bind)     : %s\n", cfg.ListenAddr)
		fmt.Printf("    4) Endpoint Host override    : %s\n", cfg.EndpointHost)
		fmt.Printf("    5) Chunk Size (bytes)        : %d\n", cfg.ChunkSizeBytes)
		fmt.Printf("    6) Temp Backup Directory     : %s\n", cfg.TempBackupDir)
		fmt.Printf("    7) Log File                  : %s\n", cfg.LogFile)
		fmt.Printf("    8) Log Level                 : %s\n", cfg.LogLevel)
		fmt.Println()
		fmt.Println("    s) Save and Exit")
		fmt.Println("    q) Quit without saving")
		fmt.Println()
		fmt.Print("  Select setting to update (1-8 / s / q): ")

		input, err := reader.ReadString('\n')
		if err != nil {
			return agenterrors.New(agenterrors.CodeRegisterInput, op, "failed to read input", err)
		}
		choice := strings.TrimSpace(strings.ToLower(input))

		switch choice {
		case "1":
			v := promptString(reader, "Monitool URL", cfg.MonitoolURL)
			cfg.MonitoolURL = strings.TrimRight(v, "/")
		case "2":
			cfg.ListenPort = promptInt(reader, "Listen Port (1-65535)", cfg.ListenPort, 1)
		case "3":
			cfg.ListenAddr = promptString(reader, "Listen Address (e.g. 0.0.0.0)", cfg.ListenAddr)
		case "4":
			cfg.EndpointHost = promptString(reader,
				"Endpoint Host override (blank = auto from whoami)", cfg.EndpointHost)
		case "5":
			cfg.ChunkSizeBytes = promptInt64(reader, "Chunk Size (bytes, min 1024)", cfg.ChunkSizeBytes, 1024)
		case "6":
			cfg.TempBackupDir = promptTempBackupDir(reader, cfg.TempBackupDir)
		case "7":
			cfg.LogFile = promptString(reader, "Log File Path", cfg.LogFile)
		case "8":
			v := promptString(reader, "Log Level (debug|info|warn|error)", cfg.LogLevel)
			switch strings.ToLower(v) {
			case "debug", "info", "warn", "error":
				cfg.LogLevel = strings.ToLower(v)
			default:
				fmt.Printf("    Invalid log level %q; keeping %q.\n", v, cfg.LogLevel)
			}
		case "s":
			if err := Save(cfgPath, cfg); err != nil {
				return err
			}
			fmt.Println()
			fmt.Println("  ✓ Configuration saved to:", cfgPath)
			fmt.Println("    Hint: run 'ekbak restart' to apply the changes.")
			fmt.Println()
			return nil
		case "q":
			fmt.Println()
			fmt.Println("  Discarded changes. No file written.")
			fmt.Println()
			*cfg = original
			return nil
		default:
			fmt.Println("  Invalid choice. Please select 1-8, s, or q.")
		}
	}
}

func (c *Config) applyDefaults() {
	if c.ListenPort == 0 {
		c.ListenPort = DefaultListenPort
	}
	if c.ListenAddr == "" {
		c.ListenAddr = DefaultListenAddr
	}
	if c.TokenFile == "" {
		c.TokenFile = DefaultTokenFile
	}
	if c.MonitoolSecretFile == "" {
		c.MonitoolSecretFile = DefaultMonitoolSecretFile
	}
	if c.TLSCertFile == "" {
		c.TLSCertFile = DefaultTLSCertFile
	}
	if c.TLSKeyFile == "" {
		c.TLSKeyFile = DefaultTLSKeyFile
	}
	if c.EnginesCacheFile == "" {
		c.EnginesCacheFile = DefaultEnginesCacheFile
	}
	if c.ChunkSizeBytes == 0 {
		c.ChunkSizeBytes = DefaultChunkSize
	}
	if c.TempBackupDir == "" {
		c.TempBackupDir = DefaultTempBackupDir
	}
	if c.LogFile == "" {
		c.LogFile = DefaultLogFile
	}
	if c.LogLevel == "" {
		c.LogLevel = DefaultLogLevel
	}
}

func ensureDir(path string) error {
	dir := filepath.Dir(path)
	if dir == "" || dir == "." {
		return nil
	}
	return os.MkdirAll(dir, 0755)
}

func promptString(reader *bufio.Reader, label, current string) string {
	fmt.Printf("    %s\n", label)
	fmt.Printf("      Current: %s\n", current)
	fmt.Print("      New value (press Enter to keep current): ")
	in, _ := reader.ReadString('\n')
	in = strings.TrimSpace(in)
	if in == "" {
		fmt.Println("      → kept unchanged")
		return current
	}
	fmt.Printf("      → set to %q\n", in)
	return in
}

func promptInt(reader *bufio.Reader, label string, current, min int) int {
	fmt.Printf("    %s\n", label)
	fmt.Printf("      Current: %d\n", current)
	fmt.Print("      New value (press Enter to keep current): ")
	in, _ := reader.ReadString('\n')
	in = strings.TrimSpace(in)
	if in == "" {
		fmt.Println("      → kept unchanged")
		return current
	}
	n, err := strconv.Atoi(in)
	if err != nil {
		fmt.Printf("      Invalid number; keeping %d.\n", current)
		return current
	}
	if n < min {
		fmt.Printf("      Value must be >= %d; keeping %d.\n", min, current)
		return current
	}
	fmt.Printf("      → set to %d\n", n)
	return n
}

// promptTempBackupDir is the interactive picker behind option 6 of
// PromptConfigMenu and is also reused by the post-register prompt.
// It enumerates real disks via diskinfo, lets the user pick one (or
// type a custom path), and write-tests the chosen location so an
// unwritable folder is caught here rather than mid-backup.
//
// On hosts where diskinfo can't enumerate mounts (Windows, or a
// pathological /proc/mounts failure on Linux), the function falls
// back to the original free-form text prompt — the operator can
// still type whatever path they want.
func promptTempBackupDir(reader *bufio.Reader, current string) string {
	mounts, err := diskinfo.ListUsableMounts()
	if err != nil {
		fmt.Printf("    Note: could not enumerate disks (%v) — falling back to manual entry.\n", err)
		return promptString(reader, "Temp Backup Directory", current)
	}
	if len(mounts) == 0 {
		// Non-Linux host or no real-storage mounts visible. The
		// stock free-form prompt is the right UX here.
		return promptString(reader, "Temp Backup Directory", current)
	}

	currentIdx, _ := diskinfo.MountContaining(mounts, current)

	for {
		printDiskTable(mounts, currentIdx)
		fmt.Println()
		fmt.Println("      [c] Enter a custom path")
		fmt.Println("      [b] Back to main menu (keep current)")
		fmt.Println()
		fmt.Printf("      Select [1-%d / c / b]: ", len(mounts))

		raw, _ := reader.ReadString('\n')
		in := strings.TrimSpace(strings.ToLower(raw))

		switch in {
		case "", "b":
			fmt.Println("      → kept unchanged")
			return current
		case "c":
			candidate := strings.TrimSpace(promptString(reader, "Custom temp backup path", current))
			if candidate == "" || candidate == current {
				return current
			}
			if !filepath.IsAbs(candidate) {
				fmt.Printf("      Invalid: path must be absolute (start with /). Keeping %q.\n", current)
				continue
			}
			if attemptWriteTest(reader, candidate) {
				return candidate
			}
			continue
		}

		n, err := strconv.Atoi(in)
		if err != nil || n < 1 || n > len(mounts) {
			fmt.Println("      Invalid selection.")
			continue
		}

		selected := mounts[n-1]
		// If the user re-selects the mount that already contains
		// their current temp dir, keep the existing path — don't
		// silently relocate "/var/lib/ekbak/…/temp_backups" to
		// "/ekbak-temp" just because both live on '/'.
		suggested := filepath.Join(selected.Path, "ekbak-temp")
		if currentIdx >= 0 && n-1 == currentIdx {
			suggested = current
		}

		fmt.Println()
		fmt.Printf("      Selected mount : %s (%s free)\n", selected.Path, diskinfo.HumanBytes(selected.AvailBytes))
		fmt.Printf("      Proposed path  : %s\n", suggested)

		if attemptWriteTest(reader, suggested) {
			fmt.Printf("      → set to %q\n", suggested)
			return suggested
		}
		// Failed — re-loop so the user can try a different mount /
		// fix permissions and pick again.
	}
}

// printDiskTable renders the interactive disk table for the picker.
// currentIdx is the index of the mount that contains the user's
// existing temp_backup_dir (used to draw the ★ marker), or -1 if
// no current mount could be matched.
func printDiskTable(mounts []diskinfo.Mount, currentIdx int) {
	fmt.Println()
	fmt.Println("    Available disks on this server:")
	fmt.Println()
	fmt.Printf("      %-3s %-22s %-12s %-7s %10s %10s %6s  %s\n",
		"#", "Mount", "Device", "FS", "Total", "Free", "Used%", "Note")
	fmt.Println("      ─────────────────────────────────────────────────────────────────────────────────────")
	for i, m := range mounts {
		notes := []string{}
		if i == currentIdx {
			notes = append(notes, "★ current")
		}
		if m.AvailBytes == 0 {
			notes = append(notes, "⚠ full")
		}
		if m.ReadOnly {
			notes = append(notes, "(read-only)")
		}
		if m.IsLoop {
			notes = append(notes, "(loop)")
		}
		fmt.Printf("      [%d] %-22s %-12s %-7s %10s %10s %5.0f%%  %s\n",
			i+1,
			truncateStr(m.Path, 22),
			truncateStr(m.Device, 12),
			truncateStr(m.FSType, 7),
			diskinfo.HumanBytes(m.TotalBytes),
			diskinfo.HumanBytes(m.AvailBytes),
			m.UsedPercent,
			strings.Join(notes, " "),
		)
	}
}

// attemptWriteTest runs diskinfo.WriteTest on path and prints either
// a green tick or a detailed remediation block (with ready-to-paste
// mkdir/chown/chmod commands) so the operator knows exactly what to
// do when the test fails as the unprivileged ekbak user.
func attemptWriteTest(reader *bufio.Reader, path string) bool {
	fmt.Printf("      Testing write access as user %q ... ", currentUserName())
	if err := diskinfo.WriteTest(path); err != nil {
		fmt.Println("✗")
		fmt.Println()
		fmt.Printf("      Cannot write to %q.\n", path)
		fmt.Printf("      Reason: %v\n", err)
		fmt.Println()
		fmt.Println("      Most likely the directory doesn't exist yet OR the 'ekbak'")
		fmt.Println("      system user doesn't own it. Run these as root, then re-try:")
		fmt.Println()
		fmt.Printf("        sudo mkdir -p %s\n", path)
		fmt.Printf("        sudo chown ekbak:ekbak %s\n", path)
		fmt.Printf("        sudo chmod 0750 %s\n", path)
		fmt.Println()
		fmt.Print("      Press Enter to continue...")
		_, _ = reader.ReadString('\n')
		return false
	}
	fmt.Println("✓ OK")
	return true
}

// currentUserName returns the OS username the agent is running as,
// or "<unknown>" if the lookup fails (very rare; only happens when
// the user database is unreadable).
func currentUserName() string {
	u, err := user.Current()
	if err != nil || u == nil {
		return "<unknown>"
	}
	return u.Username
}

// truncateStr clips s to n runes, replacing the tail with "..." when
// trimmed. Used to keep the disk-picker table aligned even when a
// mount path or device name is unusually long.
func truncateStr(s string, n int) string {
	if len(s) <= n {
		return s
	}
	if n <= 3 {
		return s[:n]
	}
	return s[:n-3] + "..."
}

func promptInt64(reader *bufio.Reader, label string, current, min int64) int64 {
	fmt.Printf("    %s\n", label)
	fmt.Printf("      Current: %d\n", current)
	fmt.Print("      New value (press Enter to keep current): ")
	in, _ := reader.ReadString('\n')
	in = strings.TrimSpace(in)
	if in == "" {
		fmt.Println("      → kept unchanged")
		return current
	}
	n, err := strconv.ParseInt(in, 10, 64)
	if err != nil {
		fmt.Printf("      Invalid number; keeping %d.\n", current)
		return current
	}
	if n < min {
		fmt.Printf("      Value must be >= %d; keeping %d.\n", min, current)
		return current
	}
	fmt.Printf("      → set to %d\n", n)
	return n
}
