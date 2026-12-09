package config

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// writeJSON helper: serializes v into cfgPath without touching test
// expectations elsewhere.
func writeJSON(t *testing.T, cfgPath string, v any) {
	t.Helper()
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if err := os.WriteFile(cfgPath, data, 0644); err != nil {
		t.Fatalf("write %s: %v", cfgPath, err)
	}
}

// TestLoad_ResolvesRelativePathsAgainstConfigDir verifies that every
// path field declared as relative in config.json is rewritten to an
// absolute path rooted at the config file's directory.
func TestLoad_ResolvesRelativePathsAgainstConfigDir(t *testing.T) {
	tmp := t.TempDir()
	cfgPath := filepath.Join(tmp, "config.json")

	writeJSON(t, cfgPath, map[string]any{
		"monitool_url":         "https://m.example.com",
		"token_file":           "data/.agent_token",
		"monitool_secret_file": "data/.monitool_secret",
		"tls_cert_file":        "data/agent.crt",
		"tls_key_file":         "data/agent.key",
		"engines_cache_file":   "data/engines.json",
		"temp_backup_dir":      "data/tmp",
		"log_file":             "data/agent.log",
	})

	cfg, err := Load(cfgPath)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}

	absTmp, _ := filepath.Abs(tmp)
	wantBase := filepath.Join(absTmp, "data")

	fields := map[string]string{
		"TokenFile":          cfg.TokenFile,
		"MonitoolSecretFile": cfg.MonitoolSecretFile,
		"TLSCertFile":        cfg.TLSCertFile,
		"TLSKeyFile":         cfg.TLSKeyFile,
		"EnginesCacheFile":   cfg.EnginesCacheFile,
		"TempBackupDir":      cfg.TempBackupDir,
		"LogFile":            cfg.LogFile,
	}
	for name, got := range fields {
		if !filepath.IsAbs(got) {
			t.Errorf("%s = %q; want absolute path rooted under %q", name, got, wantBase)
			continue
		}
		if !strings.HasPrefix(got, wantBase+string(filepath.Separator)) && got != wantBase {
			t.Errorf("%s = %q; want prefix %q", name, got, wantBase)
		}
	}
}

// TestLoad_PreservesAbsolutePaths verifies that absolute paths in
// config.json are passed through unchanged — Load() must not relocate
// them under the config dir.
func TestLoad_PreservesAbsolutePaths(t *testing.T) {
	tmp := t.TempDir()
	cfgPath := filepath.Join(tmp, "config.json")

	absLog := absPathForTest(t, "var", "log", "myagent.log")
	absCert := absPathForTest(t, "etc", "ssl", "agent.crt")

	writeJSON(t, cfgPath, map[string]any{
		"monitool_url":  "https://m.example.com",
		"log_file":      absLog,
		"tls_cert_file": absCert,
	})

	cfg, err := Load(cfgPath)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.LogFile != absLog {
		t.Errorf("LogFile = %q; want %q (untouched)", cfg.LogFile, absLog)
	}
	if cfg.TLSCertFile != absCert {
		t.Errorf("TLSCertFile = %q; want %q (untouched)", cfg.TLSCertFile, absCert)
	}
}

// TestSave_RelativizesPathsBackUnderConfigDir is the round-trip
// guarantee: after Load → Save, paths that started life as relative
// must still appear relative on disk (so the config file stays portable
// across hosts even though in-memory values are absolute).
func TestSave_RelativizesPathsBackUnderConfigDir(t *testing.T) {
	tmp := t.TempDir()
	cfgPath := filepath.Join(tmp, "config.json")

	writeJSON(t, cfgPath, map[string]any{
		"monitool_url": "https://m.example.com",
		"token_file":   "data/.agent_token",
		"log_file":     "data/agent.log",
	})

	cfg, err := Load(cfgPath)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if !filepath.IsAbs(cfg.TokenFile) {
		t.Fatalf("post-Load TokenFile should be absolute in memory, got %q", cfg.TokenFile)
	}

	if err := Save(cfgPath, cfg); err != nil {
		t.Fatalf("Save: %v", err)
	}

	raw, err := os.ReadFile(cfgPath)
	if err != nil {
		t.Fatalf("read back: %v", err)
	}
	var onDisk map[string]any
	if err := json.Unmarshal(raw, &onDisk); err != nil {
		t.Fatalf("parse round-trip: %v", err)
	}

	for _, k := range []string{"token_file", "log_file"} {
		v, _ := onDisk[k].(string)
		if v == "" {
			t.Errorf("%s missing in round-tripped config: %s", k, raw)
			continue
		}
		if filepath.IsAbs(v) {
			t.Errorf("%s = %q on disk; expected relative path under config dir", k, v)
		}
		if !strings.HasPrefix(v, "data/") {
			t.Errorf("%s = %q on disk; expected relative path starting with 'data/'", k, v)
		}
	}
}

// TestSave_PreservesPathsOutsideConfigDir verifies that absolute paths
// pointing outside the config directory are NOT rewritten on save —
// the user explicitly chose them, so they should stay absolute.
func TestSave_PreservesPathsOutsideConfigDir(t *testing.T) {
	tmp := t.TempDir()
	cfgPath := filepath.Join(tmp, "config.json")

	outside := absPathForTest(t, "var", "log", "myagent.log")

	writeJSON(t, cfgPath, map[string]any{
		"monitool_url": "https://m.example.com",
		"log_file":     outside,
	})

	cfg, err := Load(cfgPath)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if err := Save(cfgPath, cfg); err != nil {
		t.Fatalf("Save: %v", err)
	}

	raw, err := os.ReadFile(cfgPath)
	if err != nil {
		t.Fatalf("read back: %v", err)
	}
	var onDisk map[string]any
	if err := json.Unmarshal(raw, &onDisk); err != nil {
		t.Fatalf("parse round-trip: %v", err)
	}
	if got, _ := onDisk["log_file"].(string); got != outside {
		t.Errorf("log_file = %q on disk; want %q (unchanged, outside config dir)", got, outside)
	}
}

// absPathForTest returns a platform-correct absolute path so the same
// test source compiles and runs on Windows (C:\var\log\…) and POSIX
// (/var/log/…).
func absPathForTest(t *testing.T, segments ...string) string {
	t.Helper()
	root := string(filepath.Separator)
	if runtime.GOOS == "windows" {
		// Use the volume of the temp dir so the absolute path is on
		// the same drive — keeps filepath.Rel() comparable.
		tmp, err := filepath.Abs(t.TempDir())
		if err != nil {
			t.Fatalf("abs tempdir: %v", err)
		}
		vol := filepath.VolumeName(tmp) // e.g. "C:"
		root = vol + string(filepath.Separator)
	}
	return filepath.Join(append([]string{root}, segments...)...)
}
