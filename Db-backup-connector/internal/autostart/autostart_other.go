//go:build !windows

// Phase-1 scope is Windows-only. macOS LaunchAgents and Linux systemd
// user units are deferred — the connector binary ships only on
// Windows today. These stubs let the rest of the codebase compile
// cross-platform without sprinkling build tags through the callers.
package autostart

func platformSupported() bool { return false }

func platformEnable(_ string, _ []string) error { return nil }

func platformDisable() error { return nil }

func platformCurrentValue() (string, bool, error) { return "", false, nil }
