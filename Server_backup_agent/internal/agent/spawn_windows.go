//go:build windows

package agent

import (
	"os"
	"os/exec"
	"syscall"
)

// Windows process creation flags.
//
// We intentionally hard-code these values rather than depend on
// `golang.org/x/sys/windows` to keep the module dependency-free.
//
//	DETACHED_PROCESS         (0x00000008) — child has no console
//	CREATE_NEW_PROCESS_GROUP (0x00000200) — child becomes process-group leader
//	CREATE_NO_WINDOW         (0x08000000) — no window is created for console apps
const (
	winDetachedProcess       = 0x00000008
	winCreateNewProcessGroup = 0x00000200
	winCreateNoWindow        = 0x08000000
)

// applyDetachAttrs configures `cmd` so the spawned process runs detached
// from the current console (no inherited stdio, no shared CTRL+C handling).
func applyDetachAttrs(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: winDetachedProcess | winCreateNewProcessGroup | winCreateNoWindow,
		HideWindow:    true,
	}
}

// killProcess terminates the given process. Windows has no SIGTERM
// equivalent that we can deliver across processes without admin rights, so
// we use the platform-native abrupt termination. The agent's PID file will
// not be cleaned up by the killed process — Restart handles that.
func killProcess(proc *os.Process) error {
	return proc.Kill()
}

// Windows constants used by isProcessAlive — hard-coded to avoid pulling
// in `golang.org/x/sys/windows`.
const (
	processQueryLimitedInformation = 0x1000
	stillActive                    = 259
)

// isProcessAlive determines whether a Windows process is still running.
//
// Go's portable `os.Process.Signal(syscall.Signal(0))` returns
// "unsupported" on Windows, so we use the platform API directly:
//
//  1. OpenProcess with PROCESS_QUERY_LIMITED_INFORMATION (cheap, works
//     for processes owned by other users in many cases).
//  2. GetExitCodeProcess → if the exit code is STILL_ACTIVE (259), the
//     process has not yet exited.
//
// (STILL_ACTIVE can in theory collide with a legitimate exit code of
//  259, but that is vanishingly rare for our agent.)
func isProcessAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	h, err := syscall.OpenProcess(processQueryLimitedInformation, false, uint32(pid))
	if err != nil || h == 0 {
		return false
	}
	defer syscall.CloseHandle(h)

	var code uint32
	if err := syscall.GetExitCodeProcess(h, &code); err != nil {
		return false
	}
	return code == stillActive
}
