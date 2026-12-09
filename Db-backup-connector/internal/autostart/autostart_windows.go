//go:build windows

package autostart

import (
	"errors"
	"fmt"

	"golang.org/x/sys/windows/registry"
)

// runKeyPath is the per-user Run key. Per-user (HKCU) is intentional:
//   - No admin elevation required to write.
//   - Each Windows user account gets independent autostart state,
//     which matches the per-user nature of the credentials blob
//     (DPAPI-encrypted under the current user).
const runKeyPath = `Software\Microsoft\Windows\CurrentVersion\Run`

func platformSupported() bool { return true }

func platformEnable(exe string, args []string) error {
	if exe == "" {
		return errors.New("autostart: empty exe path")
	}
	k, _, err := registry.CreateKey(
		registry.CURRENT_USER,
		runKeyPath,
		registry.SET_VALUE|registry.QUERY_VALUE,
	)
	if err != nil {
		return fmt.Errorf("autostart: open Run key: %w", err)
	}
	defer k.Close()

	// Sweep any legacy value names left over from previous releases
	// before writing the current one. Without this, renaming the
	// product would leave Windows auto-launching the OLD exe path on
	// every login alongside the new value — a classic "why are two
	// connectors starting?" support ticket. Missing values are not
	// errors here; this is best-effort housekeeping.
	for _, legacy := range legacyAppNames {
		if legacy == AppName {
			continue
		}
		if err := k.DeleteValue(legacy); err != nil && !errors.Is(err, registry.ErrNotExist) {
			// Don't fail the whole enable on a stale-cleanup hiccup.
			// The current name still gets written below.
			continue
		}
	}

	val := formatRunValue(exe, args)

	// Skip the write when the existing value already matches — saves
	// an unnecessary registry change notification and keeps the
	// "last modified" timestamp meaningful for debugging.
	if existing, _, err := k.GetStringValue(AppName); err == nil && existing == val {
		return nil
	}

	if err := k.SetStringValue(AppName, val); err != nil {
		return fmt.Errorf("autostart: set Run value: %w", err)
	}
	return nil
}

func platformDisable() error {
	k, err := registry.OpenKey(
		registry.CURRENT_USER,
		runKeyPath,
		registry.SET_VALUE|registry.QUERY_VALUE,
	)
	if err != nil {
		// Key itself missing means there's nothing to clear — never
		// the case on a real Windows install, but treating it as a
		// no-op rather than an error keeps tests on stripped VMs
		// happy.
		if errors.Is(err, registry.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("autostart: open Run key: %w", err)
	}
	defer k.Close()

	// Disable means "stop auto-launching us under ANY name we have
	// ever shipped under" — sweep legacies first, then drop the
	// current value.
	for _, legacy := range legacyAppNames {
		if legacy == AppName {
			continue
		}
		_ = k.DeleteValue(legacy)
	}

	if err := k.DeleteValue(AppName); err != nil {
		// Missing value is the desired end state — not an error.
		if errors.Is(err, registry.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("autostart: delete Run value: %w", err)
	}
	return nil
}

func platformCurrentValue() (string, bool, error) {
	k, err := registry.OpenKey(
		registry.CURRENT_USER,
		runKeyPath,
		registry.QUERY_VALUE,
	)
	if err != nil {
		if errors.Is(err, registry.ErrNotExist) {
			return "", false, nil
		}
		return "", false, fmt.Errorf("autostart: open Run key: %w", err)
	}
	defer k.Close()

	val, _, err := k.GetStringValue(AppName)
	if err != nil {
		if errors.Is(err, registry.ErrNotExist) {
			return "", false, nil
		}
		return "", false, fmt.Errorf("autostart: read Run value: %w", err)
	}
	return val, true, nil
}
