// Common process-spawn logic used by `restart` and `run -bg`.
//
// The platform-specific bits (`applyDetachAttrs` and `killProcess`) live in
// `spawn_windows.go` / `spawn_unix.go`.
package agent

import (
	"fmt"
	"net"
	"os"
	"os/exec"
	"strconv"
	"time"

	"server-backup-agent/internal/config"
	agenterrors "server-backup-agent/internal/errors"
)

// isProcessAlive is implemented per-OS in `spawn_unix.go` and
// `spawn_windows.go` because Go's standard library does not offer a
// reliable cross-platform "is PID alive" check.

// spawnDetached launches a new agent process detached from the current
// console / shell session. Returns the new PID on success.
func spawnDetached(cfg *config.Config, cfgPath string) (int, error) {
	const op = "agent.spawnDetached"

	exe, err := os.Executable()
	if err != nil {
		return 0, agenterrors.New(agenterrors.CodeAgentStart, op, "could not resolve executable path", err)
	}

	args := []string{"-config", cfgPath, "run"}
	cmd := exec.Command(exe, args...)
	cmd.Dir, _ = os.Getwd()
	cmd.Stdin = nil
	cmd.Stdout = nil
	cmd.Stderr = nil

	applyDetachAttrs(cmd)

	if err := cmd.Start(); err != nil {
		return 0, agenterrors.New(agenterrors.CodeAgentStart, op, "failed to start agent in background", err)
	}

	pid := cmd.Process.Pid
	if rerr := cmd.Process.Release(); rerr != nil {
		fmt.Printf("    (warning: failed to release process handle: %v)\n", rerr)
	}
	_ = cfg

	return pid, nil
}

// checkListenPortFree probes the configured listen address/port to detect
// the common "another instance (or unrelated service) is already bound to
// our port" case BEFORE we spawn a detached child that would silently die
// with "address already in use".
//
// Returns nil if the port can be bound; otherwise returns a structured
// AgentError with an actionable message. We deliberately re-bind on the
// same address the agent itself will use, so a wildcard 0.0.0.0 probe
// also catches per-IP conflicts and vice versa.
func checkListenPortFree(cfg *config.Config) error {
	const op = "agent.checkListenPortFree"

	addr := net.JoinHostPort(cfg.ListenAddr, strconv.Itoa(cfg.ListenPort))
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		msg := fmt.Sprintf(
			"port %s is already in use — another instance of ekbak or a "+
				"different service is listening there. Check with "+
				"`ss -tlnp | grep %d` (Linux) or `Get-NetTCPConnection -LocalPort %d` "+
				"(Windows), stop the conflicting process, then retry",
			addr, cfg.ListenPort, cfg.ListenPort,
		)
		return agenterrors.New(agenterrors.CodeAgentStart, op, msg, err)
	}
	_ = ln.Close()
	return nil
}

// waitForExit polls until the process is gone, up to roughly 30 seconds.
// Returns true if the process actually exited before the timeout.
func waitForExit(pid int) bool {
	for i := 0; i < 60; i++ {
		if !isProcessAlive(pid) {
			return true
		}
		time.Sleep(500 * time.Millisecond)
	}
	return false
}
