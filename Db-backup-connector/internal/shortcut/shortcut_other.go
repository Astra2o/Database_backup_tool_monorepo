//go:build !windows

// Phase-1 scope is Windows-only. macOS Spotlight and Linux desktop
// files (.desktop / xdg-desktop-menu) are deferred. These stubs let
// the rest of the codebase compile cross-platform.
package shortcut

func platformSupported() bool { return false }

func platformInstall(_ string, _ []string) error { return nil }

func platformRemove() error { return nil }

func platformCurrent() (string, string, bool, error) { return "", "", false, nil }
