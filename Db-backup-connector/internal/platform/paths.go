// Package platform centralises OS-specific filesystem locations so the
// rest of the codebase can ask for "the data dir" or "the logs dir"
// without caring whether it's running on Windows, macOS, or Linux.
package platform

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
)

const appFolder = "DbBackupCollector"

// Paths is the resolved set of on-disk locations the collector uses.
// Created via Resolve once at startup and reused everywhere.
type Paths struct {
	Root        string // %APPDATA%\DbBackupCollector
	ConfigFile  string // <root>\config.json
	SecretsFile string // <root>\credentials.dat
	LockoutFile string // <root>\lockout.json  (present ⇒ admin-driven stop)
	DataDir     string // <root>\data
	DBFile      string // <root>\data\collector.db
	DownloadDir string // <root>\downloads (default; user-overridable)
	LogsDir     string // <root>\logs
}

// Resolve computes the standard application paths for the current OS
// and ensures every directory exists with sensible permissions.
func Resolve() (*Paths, error) {
	root, err := defaultRoot()
	if err != nil {
		return nil, fmt.Errorf("resolve root: %w", err)
	}

	p := &Paths{
		Root:        root,
		ConfigFile:  filepath.Join(root, "config.json"),
		SecretsFile: filepath.Join(root, "credentials.dat"),
		LockoutFile: filepath.Join(root, "lockout.json"),
		DataDir:     filepath.Join(root, "data"),
		DBFile:      filepath.Join(root, "data", "collector.db"),
		DownloadDir: filepath.Join(root, "downloads"),
		LogsDir:     filepath.Join(root, "logs"),
	}

	for _, dir := range []string{p.Root, p.DataDir, p.DownloadDir, p.LogsDir} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return nil, fmt.Errorf("mkdir %s: %w", dir, err)
		}
	}

	return p, nil
}

func defaultRoot() (string, error) {
	switch runtime.GOOS {
	case "windows":
		if v := os.Getenv("APPDATA"); v != "" {
			return filepath.Join(v, appFolder), nil
		}
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		return filepath.Join(home, "AppData", "Roaming", appFolder), nil
	case "darwin":
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		return filepath.Join(home, "Library", "Application Support", appFolder), nil
	default:
		if v := os.Getenv("XDG_DATA_HOME"); v != "" {
			return filepath.Join(v, appFolder), nil
		}
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		return filepath.Join(home, ".local", "share", appFolder), nil
	}
}

// EnsureDir is a tiny helper for callers (download path changes,
// per-server subdirs) that need to make a directory on the fly.
func EnsureDir(path string) error {
	return os.MkdirAll(path, 0o755)
}
