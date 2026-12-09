// Package autostart owns the OS-level "start this exe when the user
// logs in" hook. On Windows this means writing a value under
//
//	HKCU\Software\Microsoft\Windows\CurrentVersion\Run
//
// On macOS / Linux it is currently a no-op (Phase-1 scope: Windows
// only — the connector ships as a single Windows binary).
//
// The package is intentionally tiny and dependency-free so it can be
// imported from internal/app without dragging anything heavy.
//
// Usage from the app layer:
//
//	autostart.Apply(autostart.Desired{
//	    Enabled: cfg.AutoStartOnLogin,
//	    Args:    []string{"--headless"},
//	})
//
// Status() is exposed so the Settings UI can show the operator
// exactly what's registered (and warn when the exe path has moved
// since the value was written — typical after an in-place upgrade).
package autostart

import (
	"os"
	"path/filepath"
	"strings"
)

// AppName is the registry value name (Windows) / launch-agent label
// (other OSes when implemented). Kept short and stable — changing it
// would orphan the previously-written entry on every existing install.
const AppName = "EkBackupConnector"

// legacyAppNames are previous values of AppName we have shipped under.
// On Windows we delete these from the Run key whenever we (re-)apply
// autostart so a renamed binary doesn't leave the OS auto-launching
// the old exe path on next login. New names go at the end; never
// remove an entry — even years after a rename, some user out there
// still has the old value sitting in their registry.
var legacyAppNames = []string{
	"DbBackupCollector",
}

// Desired is the caller's intent. Args are appended after the exe path
// in the launch command line; the caller is responsible for any
// shell-sensitive characters (we don't accept arbitrary user input —
// it's always the literal "--headless" string from main.go).
type Desired struct {
	Enabled bool
	Args    []string
}

// State is the current OS-recorded state, plus drift information so
// the UI can render a "Re-register" hint after an in-place upgrade.
type State struct {
	// Supported is false on platforms where this package is a no-op
	// (everything except Windows today). The UI hides the toggle in
	// that case.
	Supported bool `json:"supported"`

	// Enabled is true when the OS will launch the exe on next login.
	Enabled bool `json:"enabled"`

	// RegisteredCommand is the full command line currently stored
	// (e.g. `"C:\path\collector.exe" --headless`). Empty when not
	// enabled.
	RegisteredCommand string `json:"registeredCommand"`

	// RegisteredExe is the exe path extracted from RegisteredCommand
	// (just the first token, unquoted). Empty when not enabled.
	RegisteredExe string `json:"registeredExe"`

	// CurrentExe is os.Executable() for the running process. Used by
	// the UI to compare against RegisteredExe.
	CurrentExe string `json:"currentExe"`

	// Drift is true when Enabled is true and RegisteredExe points to
	// a different absolute file than CurrentExe. Indicates the exe
	// was moved/upgraded since autostart was last applied; calling
	// Apply again with Enabled=true will repair it.
	Drift bool `json:"drift"`
}

// Apply reconciles the OS to match `d`. It is safe to call repeatedly
// and idempotent: re-applying the same enabled state with the same
// exe path is a no-op as far as OS state is concerned. When enabling,
// the current process's own exe path (os.Executable) is used — this
// makes autostart self-healing across binary moves: every successful
// boot rewrites the value with the path the OS just launched.
func Apply(d Desired) error {
	if !platformSupported() {
		return nil
	}
	if !d.Enabled {
		return platformDisable()
	}
	exe, err := currentExe()
	if err != nil {
		return err
	}
	return platformEnable(exe, d.Args)
}

// Status returns the current OS-recorded state. Errors from the OS
// layer are surfaced verbatim so the UI can render them; a missing
// value is reported as Enabled=false, not as an error.
func Status() (State, error) {
	cur, _ := currentExe() // best-effort; UI can render empty
	st := State{Supported: platformSupported(), CurrentExe: cur}

	if !st.Supported {
		return st, nil
	}

	cmd, ok, err := platformCurrentValue()
	if err != nil {
		return st, err
	}
	if !ok {
		return st, nil
	}
	st.Enabled = true
	st.RegisteredCommand = cmd
	st.RegisteredExe = extractExe(cmd)
	if cur != "" && st.RegisteredExe != "" {
		st.Drift = !samePath(st.RegisteredExe, cur)
	}
	return st, nil
}

// currentExe resolves the running process's exe path to its canonical
// absolute form. os.Executable on Windows already returns an absolute
// path with the .exe suffix, but symlinks (rare on Windows, common on
// macOS via Homebrew) get resolved here so registry comparison is
// stable across launches via different shortcuts.
func currentExe() (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	resolved, err := filepath.EvalSymlinks(exe)
	if err != nil {
		// Symlink resolution failures are not fatal — fall back to
		// the raw path. This happens on Windows when the exe lives on
		// a network share without proper permissions; the registry
		// value is still useful even if drift detection is fuzzier.
		return filepath.Clean(exe), nil
	}
	return filepath.Clean(resolved), nil
}

// extractExe pulls the leading executable path out of a Run-key
// command line. Handles both `"C:\Program Files\app.exe" --flag` and
// `C:\noSpaces\app.exe --flag`. We don't run a real shell tokenizer —
// the value is one we wrote ourselves, so the format is known.
func extractExe(cmd string) string {
	cmd = strings.TrimSpace(cmd)
	if cmd == "" {
		return ""
	}
	if strings.HasPrefix(cmd, `"`) {
		if end := strings.Index(cmd[1:], `"`); end >= 0 {
			return filepath.Clean(cmd[1 : 1+end])
		}
		return filepath.Clean(strings.Trim(cmd, `"`))
	}
	if sp := strings.Index(cmd, " "); sp >= 0 {
		return filepath.Clean(cmd[:sp])
	}
	return filepath.Clean(cmd)
}

// samePath compares two absolute paths after normalising case and
// separators — Windows paths are case-insensitive and can mix
// forward/back slashes, so a naive string compare would over-report
// drift. We don't follow symlinks again here; currentExe() already
// did that for the runtime side and the registry side is whatever we
// wrote (or whatever an installer wrote on our behalf).
func samePath(a, b string) bool {
	return strings.EqualFold(filepath.Clean(a), filepath.Clean(b))
}

// formatRunValue builds the command-line string we store. The exe is
// always quoted (paths can contain spaces — `Program Files`, user
// names with spaces, etc.). Args are appended verbatim — we only ever
// pass our own literal flags.
func formatRunValue(exe string, args []string) string {
	parts := []string{`"` + exe + `"`}
	parts = append(parts, args...)
	return strings.Join(parts, " ")
}
