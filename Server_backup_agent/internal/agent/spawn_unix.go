//go:build !windows

package agent

import (
	"os"
	"os/exec"
	"syscall"
)

// applyDetachAttrs starts the child process in a new session so that it
// survives the parent shell exiting (equivalent to `nohup ... &`).
func applyDetachAttrs(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Setsid: true,
	}
}

// killProcess sends SIGTERM to the given process so the agent can finish
// any in-flight backup and exit cleanly.
func killProcess(proc *os.Process) error {
	return proc.Signal(syscall.SIGTERM)
}

// isProcessAlive uses the classic Unix trick of delivering signal 0
// (which performs all the existence/permission checks of a real signal
// delivery but does not actually deliver anything).
func isProcessAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	proc, err := os.FindProcess(pid)
	if err != nil {
		return false
	}
	return proc.Signal(syscall.Signal(0)) == nil
}
