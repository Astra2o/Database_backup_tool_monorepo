// Implementation of the `stop` command: gracefully stop a running
// agent and clean up its state.
//
// In systemd mode we just delegate to `systemctl stop ekbak` and let
// systemd own the lifecycle (graceful shutdown via SIGTERM is built
// into the unit). In self-managed mode we keep the original PID-file
// based path.
package agent

import (
	"fmt"
	"os"

	"server-backup-agent/internal/config"
	agenterrors "server-backup-agent/internal/errors"
)

// Stop terminates the running agent (if any) and removes its state file.
// Dispatches based on DetectMode().
func Stop(cfg *config.Config) error {
	if IsSystemd() {
		return stopSystemd()
	}
	return stopSelfManaged(cfg)
}

// stopSystemd shells out to `systemctl stop ekbak`. Returns whatever
// systemctl prints — auth errors, "service not loaded", etc. surface
// directly so the user can act on them.
func stopSystemd() error {
	fmt.Println()
	fmt.Println("╔══════════════════════════════════════════════════════════════╗")
	fmt.Println("║                       ekbak — Stop                          ║")
	fmt.Println("╚══════════════════════════════════════════════════════════════╝")
	fmt.Println()
	fmt.Println("  → Stopping ekbak.service via systemd ...")
	if err := runSystemctl("stop", SystemdServiceName); err != nil {
		return agenterrors.New(agenterrors.CodeAgentShutdown, "agent.stopSystemd",
			"systemctl stop failed (try with sudo if running as a regular user)", err)
	}
	if systemctlIsActive() {
		fmt.Println("  ! Service is still reported active — it may be in the middle of shutting down.")
		fmt.Println("    Run `ekbak status` again in a few seconds to confirm.")
	} else {
		fmt.Println("  ✓ Service stopped.")
	}
	fmt.Println()
	return nil
}

// stopSelfManaged is the original PID-signal based stop, used on
// Windows / dev / non-systemd Linux installs.
func stopSelfManaged(cfg *config.Config) error {
	const op = "agent.stopSelfManaged"

	fmt.Println()
	fmt.Println("╔══════════════════════════════════════════════════════════════╗")
	fmt.Println("║                       ekbak — Stop                          ║")
	fmt.Println("╚══════════════════════════════════════════════════════════════╝")
	fmt.Println()

	state, err := ReadState(cfg)
	if err != nil {
		fmt.Println("  → No state file found — agent does not appear to be running.")
		return nil
	}
	if state == nil || state.PID <= 0 {
		fmt.Println("  → State file has no PID — nothing to stop.")
		RemoveState(cfg)
		return nil
	}
	if !isProcessAlive(state.PID) {
		fmt.Printf("  → PID %d is not alive — removing stale state file.\n", state.PID)
		RemoveState(cfg)
		return nil
	}

	fmt.Printf("  → Stopping agent (PID %d)...\n", state.PID)
	proc, err := os.FindProcess(state.PID)
	if err != nil {
		return agenterrors.New(agenterrors.CodeAgentShutdown, op, "could not locate process", err)
	}
	if err := killProcess(proc); err != nil {
		return agenterrors.New(agenterrors.CodeAgentShutdown, op, "could not signal process", err)
	}

	if waitForExit(state.PID) {
		fmt.Printf("  ✓ Agent stopped (PID %d)\n", state.PID)
	} else {
		fmt.Printf("  ! Process %d did not exit within 30s. It may still be shutting down.\n", state.PID)
	}

	RemoveState(cfg)
	fmt.Println()
	return nil
}
