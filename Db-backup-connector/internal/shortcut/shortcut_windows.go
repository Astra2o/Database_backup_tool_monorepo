//go:build windows

package shortcut

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
)

func platformSupported() bool { return true }

// startMenuDir returns the per-user Start-menu Programs folder.
// We resolve it via APPDATA rather than calling SHGetKnownFolderPath
// to keep this package CGO-free; the APPDATA layout is stable since
// Windows Vista and matches what Wails / installers use.
func startMenuDir() (string, error) {
	appdata := os.Getenv("APPDATA")
	if appdata == "" {
		return "", errors.New("shortcut: APPDATA not set")
	}
	return filepath.Join(appdata, "Microsoft", "Windows", "Start Menu", "Programs"), nil
}

// allUsersStartMenuDir returns the machine-wide Start-menu Programs
// folder. The NSIS installer (running elevated) writes its shortcut
// here, so we treat its presence as "an admin has already made the
// app searchable for every user on this PC" and skip our per-user
// duplicate.
//
// ProgramData is the canonical location; the legacy XP-era path is
// not supported (the connector requires Windows 10+).
func allUsersStartMenuDir() string {
	programData := os.Getenv("ProgramData")
	if programData == "" {
		return ""
	}
	return filepath.Join(programData, "Microsoft", "Windows", "Start Menu", "Programs")
}

// allUsersShortcutExists reports whether a machine-wide .lnk for the
// current display name OR any legacy display name is already on disk.
// We don't validate the target path — once the installer has put a
// .lnk there, that's the source of truth and our per-user copy is
// strictly noise.
func allUsersShortcutExists() bool {
	dir := allUsersStartMenuDir()
	if dir == "" {
		return false
	}
	names := append([]string{AppName}, legacyAppNames...)
	for _, n := range names {
		if _, err := os.Stat(filepath.Join(dir, n+".lnk")); err == nil {
			return true
		}
	}
	return false
}

// shortcutPath is the absolute path of THIS app's .lnk for the given
// display name. Note that Windows uses the file's base name (without
// the .lnk extension) as the searchable label.
func shortcutPath(name string) (string, error) {
	dir, err := startMenuDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, name+".lnk"), nil
}

func platformInstall(exe string, args []string) error {
	if exe == "" {
		return errors.New("shortcut: empty exe path")
	}

	// If the NSIS installer already dropped an all-users shortcut,
	// defer to it — that file is owned by the uninstaller and will
	// be cleaned up when the user removes the app via Apps &
	// Features. Creating a per-user duplicate would survive the
	// uninstall as a dead .lnk pointing at a deleted exe, which is
	// the classic "phantom Start Menu entry" bug.
	//
	// We also sweep any per-user .lnk that may have been created by
	// an earlier build before this check was added.
	if allUsersShortcutExists() {
		_ = platformRemove()
		return nil
	}

	dir, err := startMenuDir()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("shortcut: mkdir %q: %w", dir, err)
	}

	// Sweep legacy names first so a renamed binary doesn't leave a
	// dead "DB Backup Collector.lnk" sitting next to the new entry.
	for _, legacy := range legacyAppNames {
		if legacy == AppName {
			continue
		}
		if p, err := shortcutPath(legacy); err == nil {
			_ = os.Remove(p)
		}
	}

	lnk, err := shortcutPath(AppName)
	if err != nil {
		return err
	}
	workDir := filepath.Dir(exe)
	iconPath := exe // exe holds its own embedded icon (set by Wails build)
	argLine := joinArgs(args)

	// Skip the rewrite when the existing .lnk already points at the
	// same exe + args + icon. This keeps the file's modified-time
	// meaningful for debugging and avoids touching the Shell every
	// startup. Errors here are non-fatal — worst case we overwrite.
	if existing, err := readShortcut(lnk); err == nil &&
		samePath(existing.target, exe) &&
		existing.args == argLine &&
		samePath(existing.iconPath, iconPath) {
		return nil
	}

	return writeShortcut(lnk, shortcutData{
		target:      exe,
		args:        argLine,
		workingDir:  workDir,
		description: Description,
		iconPath:    iconPath,
	})
}

func platformRemove() error {
	// Sweep current + every legacy name. Missing files are not errors;
	// the desired end state is "no shortcut exists".
	names := append([]string{AppName}, legacyAppNames...)
	for _, n := range names {
		p, err := shortcutPath(n)
		if err != nil {
			continue
		}
		if err := os.Remove(p); err != nil && !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("shortcut: remove %q: %w", p, err)
		}
	}
	return nil
}

func platformCurrent() (path string, target string, exists bool, err error) {
	// Search per-user first, then fall back to the machine-wide
	// installer-managed location. We report whichever exists so the
	// Settings UI shows the "real" shortcut regardless of which
	// codepath created it.
	candidates := []string{}
	if userDir, derr := startMenuDir(); derr == nil {
		candidates = append(candidates, filepath.Join(userDir, AppName+".lnk"))
	}
	if allDir := allUsersStartMenuDir(); allDir != "" {
		candidates = append(candidates, filepath.Join(allDir, AppName+".lnk"))
	}

	for _, lnk := range candidates {
		if _, statErr := os.Stat(lnk); statErr != nil {
			if errors.Is(statErr, os.ErrNotExist) {
				continue
			}
			return "", "", false, fmt.Errorf("shortcut: stat %q: %w", lnk, statErr)
		}
		data, rerr := readShortcut(lnk)
		if rerr != nil {
			// The file exists but we couldn't parse it — still
			// report it as enabled so the UI can show drift, but
			// with an empty target so the drift comparison fails
			// cleanly.
			return lnk, "", true, nil
		}
		return lnk, data.target, true, nil
	}
	return "", "", false, nil
}

// shortcutData is the subset of .lnk fields we read/write.
type shortcutData struct {
	target      string
	args        string
	workingDir  string
	description string
	iconPath    string
}

// writeShortcut creates or overwrites a .lnk file by shelling out to
// a hidden PowerShell that drives the WScript.Shell COM object. This
// keeps the connector CGO-free and dependency-free — PowerShell ships
// with every supported Windows version and the WScript.Shell API has
// been stable since Windows 2000.
//
// Why not write the binary .lnk format ourselves? The MS-SHLLINK spec
// is 80+ pages and getting LinkInfo + IDList encoding wrong produces
// shortcuts that "work" in Explorer but are not indexed by Start
// search — exactly the failure mode we want to avoid.
func writeShortcut(path string, d shortcutData) error {
	// ps-escape: single-quote strings, doubling any embedded single
	// quotes. The target/icon paths in normal use are filesystem
	// paths under the user profile so they don't contain quotes,
	// but a defensive escape is essentially free.
	q := func(s string) string {
		return "'" + strings.ReplaceAll(s, "'", "''") + "'"
	}

	script := strings.Join([]string{
		"$ErrorActionPreference = 'Stop'",
		"$sh = New-Object -ComObject WScript.Shell",
		"$lnk = $sh.CreateShortcut(" + q(path) + ")",
		"$lnk.TargetPath = " + q(d.target),
		"$lnk.Arguments = " + q(d.args),
		"$lnk.WorkingDirectory = " + q(d.workingDir),
		"$lnk.Description = " + q(d.description),
		"$lnk.IconLocation = " + q(d.iconPath+",0"),
		"$lnk.WindowStyle = 1",
		"$lnk.Save()",
	}, "; ")

	cmd := exec.Command("powershell.exe",
		"-NoProfile",
		"-NonInteractive",
		"-ExecutionPolicy", "Bypass",
		"-WindowStyle", "Hidden",
		"-Command", script,
	)
	// Hide the console window — we're being called from a GUI
	// process so a flashing black box on every boot would look
	// broken even though it works.
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}

	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("shortcut: write %q: %w (ps output: %s)", path, err, strings.TrimSpace(string(out)))
	}
	return nil
}

// readShortcut pulls TargetPath + Arguments + IconLocation back out
// of an existing .lnk via WScript.Shell. Only used for the "is the
// shortcut already correct?" idempotency check — a read failure is
// non-fatal (we just rewrite the file).
func readShortcut(path string) (shortcutData, error) {
	script := strings.Join([]string{
		"$ErrorActionPreference = 'Stop'",
		"$sh = New-Object -ComObject WScript.Shell",
		"$lnk = $sh.CreateShortcut('" + strings.ReplaceAll(path, "'", "''") + "')",
		// Emit one field per line in a parser-friendly key=value form.
		// Wrap each value in markers so trailing whitespace in the
		// payload doesn't confuse the parser.
		"Write-Output (\"target=<\" + $lnk.TargetPath + \">\")",
		"Write-Output (\"args=<\" + $lnk.Arguments + \">\")",
		"Write-Output (\"icon=<\" + $lnk.IconLocation + \">\")",
	}, "; ")

	cmd := exec.Command("powershell.exe",
		"-NoProfile",
		"-NonInteractive",
		"-ExecutionPolicy", "Bypass",
		"-WindowStyle", "Hidden",
		"-Command", script,
	)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}

	out, err := cmd.Output()
	if err != nil {
		return shortcutData{}, err
	}

	var d shortcutData
	for _, line := range strings.Split(string(out), "\n") {
		line = strings.TrimRight(line, "\r ")
		switch {
		case strings.HasPrefix(line, "target=<") && strings.HasSuffix(line, ">"):
			d.target = line[len("target=<") : len(line)-1]
		case strings.HasPrefix(line, "args=<") && strings.HasSuffix(line, ">"):
			d.args = line[len("args=<") : len(line)-1]
		case strings.HasPrefix(line, "icon=<") && strings.HasSuffix(line, ">"):
			// IconLocation is "<path>,<index>"; strip the trailing
			// index so callers compare just the file path.
			raw := line[len("icon=<") : len(line)-1]
			if comma := strings.LastIndex(raw, ","); comma >= 0 {
				d.iconPath = raw[:comma]
			} else {
				d.iconPath = raw
			}
		}
	}
	return d, nil
}

// joinArgs flattens a slice of args into a single command-line
// string the same way the autostart Run-key entry expects. We do not
// shell-tokenize because the only args we ever pass are our own
// literal flags (e.g. "--headless"), and in the shortcut case the
// default is no args at all.
func joinArgs(args []string) string {
	if len(args) == 0 {
		return ""
	}
	return strings.Join(args, " ")
}
