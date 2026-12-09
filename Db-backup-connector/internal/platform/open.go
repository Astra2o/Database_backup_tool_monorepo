package platform

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
)

// RevealInFileManager opens the OS file manager focused on `path`.
// On Windows the file is selected inside Explorer; on macOS the
// equivalent `open -R` reveals the item in Finder; on Linux we fall
// back to opening the parent directory because xdg-open has no
// universal "reveal" verb.
//
// The path must be absolute. If it does not exist we return an error
// so the UI can surface a meaningful message instead of silently
// launching an empty Explorer window.
func RevealInFileManager(path string) error {
	if path == "" {
		return fmt.Errorf("reveal: empty path")
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return fmt.Errorf("reveal: abs %s: %w", path, err)
	}
	if _, err := os.Stat(abs); err != nil {
		return fmt.Errorf("reveal: %s: %w", abs, err)
	}

	switch runtime.GOOS {
	case "windows":
		// `explorer /select,"<path>"` opens File Explorer with the
		// item highlighted. Explorer parses the rest of the command
		// line itself, so we pass the comma-prefixed argument as one
		// token. A non-zero exit code from explorer is normal even on
		// success, so we ignore Run's error and treat the launch as
		// best-effort.
		_ = exec.Command("explorer.exe", "/select,"+abs).Start()
		return nil
	case "darwin":
		return exec.Command("open", "-R", abs).Start()
	default:
		// xdg-open targets the parent directory because Linux file
		// managers do not share a common "reveal" verb.
		dir := abs
		if fi, err := os.Stat(abs); err == nil && !fi.IsDir() {
			dir = filepath.Dir(abs)
		}
		return exec.Command("xdg-open", dir).Start()
	}
}

// OpenWithDefaultApp launches `path` with whatever application the OS
// has associated with the file's extension (e.g. WinRAR / 7-Zip / the
// built-in zip viewer for .zip on Windows). The same call works on
// directories — they open in the file manager.
func OpenWithDefaultApp(path string) error {
	if path == "" {
		return fmt.Errorf("open: empty path")
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return fmt.Errorf("open: abs %s: %w", path, err)
	}
	if _, err := os.Stat(abs); err != nil {
		return fmt.Errorf("open: %s: %w", abs, err)
	}

	switch runtime.GOOS {
	case "windows":
		// `cmd /c start "" "<path>"` — the empty quoted string is a
		// throwaway window title, required because the first quoted
		// argument to `start` is otherwise treated as the title and
		// the actual path is dropped.
		return exec.Command("cmd", "/c", "start", "", abs).Start()
	case "darwin":
		return exec.Command("open", abs).Start()
	default:
		return exec.Command("xdg-open", abs).Start()
	}
}
