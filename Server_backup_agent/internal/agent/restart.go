// Implementation of the `restart` command: stop the running agent (if
// any) and relaunch it.
//
// In systemd mode this delegates to `systemctl restart ekbak` — clean,
// race-free, and idempotent. In self-managed mode we keep the original
// PID-signal + spawn-detached path.
package agent

import (
	"fmt"
	"os"
	"time"

	"server-backup-agent/internal/config"
	agenterrors "server-backup-agent/internal/errors"
)

// Restart stops the currently running agent (if any) and spawns a new
// agent process. Dispatches based on DetectMode().
func Restart(cfg *config.Config, cfgPath string) error {
	if IsSystemd() {
		return restartSystemd()
	}
	return restartSelfManaged(cfg, cfgPath)
}

// restartSystemd shells out to `systemctl restart ekbak`. systemd
// handles the stop/start sequence atomically — no port-collision
// window, no orphan-process risk.
func restartSystemd() error {
	fmt.Println()
	fmt.Println("╔══════════════════════════════════════════════════════════════╗")
	fmt.Println("║                    ekbak — Restart                          ║")
	fmt.Println("╚══════════════════════════════════════════════════════════════╝")
	fmt.Println()
	fmt.Println("  → Restarting ekbak.service via systemd ...")
	if err := runSystemctl("restart", SystemdServiceName); err != nil {
		return agenterrors.New(agenterrors.CodeAgentStart, "agent.restartSystemd",
			"systemctl restart failed (try with sudo if running as a regular user)", err)
	}
	if systemctlIsActive() {
		fmt.Println("  ✓ Service restarted.")
	} else {
		fmt.Println("  ! Service is not active after restart — check `ekbak logs` for errors.")
	}
	fmt.Println()
	fmt.Println("    Tail logs   : ekbak logs")
	fmt.Println("    Status      : ekbak status")
	fmt.Println()
	return nil
}

// restartSelfManaged is the original PID-signal + spawn-detached flow,
// used on Windows / dev / non-systemd Linux installs.
func restartSelfManaged(cfg *config.Config, cfgPath string) error {
	fmt.Println()
	fmt.Println("╔══════════════════════════════════════════════════════════════╗")
	fmt.Println("║                    ekbak — Restart                          ║")
	fmt.Println("╚══════════════════════════════════════════════════════════════╝")
	fmt.Println()

	state, err := ReadState(cfg)
	switch {
	case err != nil:
		fmt.Println("  → No state file found; assuming no running agent.")
	case state == nil || state.PID <= 0:
		fmt.Println("  → State file has no PID; assuming no running agent.")
	case !isProcessAlive(state.PID):
		fmt.Printf("  → PID %d is not alive; cleaning up stale state file.\n", state.PID)
		RemoveState(cfg)
	default:
		fmt.Printf("  → Stopping running agent (PID %d)...\n", state.PID)
		if proc, ferr := os.FindProcess(state.PID); ferr == nil {
			if kerr := killProcess(proc); kerr != nil {
				fmt.Printf("    could not stop: %v (continuing anyway)\n", kerr)
			} else if waitForExit(state.PID) {
				fmt.Println("    ✓ stopped.")
			} else {
				fmt.Println("    ! process did not exit within 30s; spawning anyway.")
			}
		}
		RemoveState(cfg)
	}

	// Pre-flight: after stopping the previous instance the port should
	// be free. If it isn't (orphan process / unrelated service), bail
	// out loudly instead of spawning a doomed detached child.
	if err := checkListenPortFree(cfg); err != nil {
		return err
	}

	fmt.Println("  → Spawning new agent in background...")
	pid, err := spawnDetached(cfg, cfgPath)
	if err != nil {
		return err
	}

	time.Sleep(750 * time.Millisecond)

	if isProcessAlive(pid) {
		fmt.Printf("  ✓ Agent restarted in background (PID %d)\n", pid)
	} else {
		fmt.Printf("  ! Spawned PID %d but it is no longer running — check %s for errors.\n", pid, cfg.LogFile)
	}
	fmt.Printf("    Logs   : %s\n", cfg.LogFile)
	fmt.Printf("    Config : %s\n", cfgPath)
	fmt.Println()
	fmt.Println("    Tail logs   : ekbak logs")
	fmt.Println("    Status      : ekbak status")
	fmt.Println("    Stop        : ekbak stop")
	fmt.Println()

	return nil
}
