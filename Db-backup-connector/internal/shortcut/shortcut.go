// Package shortcut owns the OS-level "make this app searchable in
// the Start menu / launcher" hook.
//
// Why this exists separate from autostart:
//
//   autostart   = "launch us when the user logs in"   (Run-key)
//   shortcut    = "let the user FIND us"              (Start Menu .lnk)
//
// They are independent: an operator may want the connector to be
// searchable in Start without it auto-launching at login, or vice
// versa. Keeping them in separate packages keeps each one small.
//
// On Windows the implementation drops a Shell Link (.lnk) under
//
//	%APPDATA%\Microsoft\Windows\Start Menu\Programs\<AppName>.lnk
//
// which is the standard per-user Start menu folder Windows search
// indexes. Per-user (HKCU/APPDATA) is intentional — no admin
// elevation, matches autostart's per-user scope, and survives
// reinstalls/upgrades cleanly.
//
// macOS / Linux are no-ops for now (Phase-1 ships Windows-only).
package shortcut

import (
	"os"
	"path/filepath"
)

// AppName is the display name used for the .lnk file (Windows) /
// .desktop file (Linux, future). This is what the user sees in the
// Start menu list and what they type into Windows search.
//
// Keep this human-readable — unlike the autostart registry value
// (which we keep machine-flavoured for HKCU compatibility), THIS
// string is what appears as the Start-menu label.
const AppName = "EK Backup Connector"

// Description is the tooltip / Comment shown when the user hovers
// the shortcut. Windows search also indexes it, so a couple of
// extra keywords here ("backup", "database", "connector") help users
// find the app by intent rather than just by exact name.
const Description = "EK Backup Connector — local agent that downloads database backups from Monitool"

// legacyAppNames are previous AppName values we have shipped under.
// On apply / remove we delete those legacy shortcuts so a renamed
// install doesn't leave a stale, broken Start menu entry pointing
// at the old exe path. Add to the END of the slice on every rename;
// never remove entries.
var legacyAppNames = []string{
	"DB Backup Collector",
}

// Desired is the caller's intent. Args are the CLI flags appended to
// the exe path when the user activates the shortcut — usually empty
// (a user-clicked Start menu entry should pop the visible window).
type Desired struct {
	Enabled bool
	Args    []string
}

// State is what we currently see on disk. Mirrors autostart.State so
// the UI/settings layer can reason about both in the same way.
type State struct {
	// Supported is false on platforms where this package is a no-op.
	Supported bool `json:"supported"`

	// Enabled is true when a shortcut file currently exists.
	Enabled bool `json:"enabled"`

	// Path is the absolute path to the shortcut file (.lnk on
	// Windows). Empty when not enabled.
	Path string `json:"path"`

	// TargetExe is the exe path the shortcut points at, as recorded
	// inside the .lnk file. Empty when not enabled or unreadable.
	TargetExe string `json:"targetExe"`

	// CurrentExe is os.Executable() for the running process.
	CurrentExe string `json:"currentExe"`

	// Drift is true when the shortcut exists but points at a
	// different exe path than the running process. Re-applying
	// Enabled=true repairs it.
	Drift bool `json:"drift"`
}

// Apply reconciles the OS to match `d`. Safe to call repeatedly and
// idempotent: re-applying Enabled with the same exe path is a no-op.
// When enabling, the current process's own exe path (os.Executable)
// is used — this makes the shortcut self-healing across binary
// moves: every successful boot rewrites the shortcut with the path
// the OS just launched.
func Apply(d Desired) error {
	if !platformSupported() {
		return nil
	}
	if !d.Enabled {
		return platformRemove()
	}
	exe, err := currentExe()
	if err != nil {
		return err
	}
	return platformInstall(exe, d.Args)
}

// Status returns the current OS-recorded state. A missing shortcut
// is reported as Enabled=false, not an error.
func Status() (State, error) {
	cur, _ := currentExe()
	st := State{Supported: platformSupported(), CurrentExe: cur}
	if !st.Supported {
		return st, nil
	}
	path, target, ok, err := platformCurrent()
	if err != nil {
		return st, err
	}
	if !ok {
		return st, nil
	}
	st.Enabled = true
	st.Path = path
	st.TargetExe = target
	if cur != "" && target != "" {
		st.Drift = !samePath(target, cur)
	}
	return st, nil
}

// currentExe resolves the running process's exe path to its
// canonical absolute form. Same pattern as autostart.currentExe —
// kept duplicated rather than introducing a shared "platformutils"
// helper because both packages are intentionally tiny and dep-free.
func currentExe() (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	resolved, err := filepath.EvalSymlinks(exe)
	if err != nil {
		return filepath.Clean(exe), nil
	}
	return filepath.Clean(resolved), nil
}

// samePath compares two absolute paths case-insensitively after
// normalising separators — matches autostart.samePath so drift
// detection is consistent across the two packages.
func samePath(a, b string) bool {
	return equalFold(filepath.Clean(a), filepath.Clean(b))
}

// equalFold is a tiny inlined version of strings.EqualFold to keep
// this package's import surface minimal.
func equalFold(a, b string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := 0; i < len(a); i++ {
		ca, cb := a[i], b[i]
		if ca >= 'A' && ca <= 'Z' {
			ca += 'a' - 'A'
		}
		if cb >= 'A' && cb <= 'Z' {
			cb += 'a' - 'A'
		}
		if ca != cb {
			return false
		}
	}
	return true
}
