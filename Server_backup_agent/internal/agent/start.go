// Implementation of the `start` and `run -bg` commands.
//
// Two distinct lifecycle entry points:
//
//   - Start             — generic "bring the agent up" command.
//                         systemd mode → systemctl start ekbak.
//                         self-managed mode → spawn detached
//                         (equivalent to `run -bg`).
//
//   - StartBackground   — explicit `run -bg`. In systemd mode this is
//                         refused with a clear error so an admin can't
//                         accidentally spawn a parallel unmanaged
//                         agent that fights for the listen port.
package agent

import (
	"fmt"
	"time"

	"server-backup-agent/internal/config"
	agenterrors "server-backup-agent/internal/errors"
)

// Start brings the agent online. Behaviour depends on DetectMode():
//
//   - ModeSystemd      → `systemctl start ekbak`
//   - ModeSelfManaged  → spawn the agent detached in the background
//                        (same code path as `run -bg`)
//
// This is the recommended command for new users — it picks the right
// lifecycle path automatically without the caller having to know
// whether the host has a systemd unit installed.
func Start(cfg *config.Config, cfgPath string) error {
	if IsSystemd() {
		return startSystemd()
	}
	return startSelfManagedBackground(cfg, cfgPath)
}

// startSystemd shells out to `systemctl start ekbak`.
func startSystemd() error {
	fmt.Println()
	fmt.Println("╔══════════════════════════════════════════════════════════════╗")
	fmt.Println("║                       ekbak — Start                         ║")
	fmt.Println("╚══════════════════════════════════════════════════════════════╝")
	fmt.Println()
	if systemctlIsActive() {
		fmt.Println("  → ekbak.service is already active. Nothing to do.")
		fmt.Println("    Status : ekbak status")
		fmt.Println()
		return nil
	}
	fmt.Println("  → Starting ekbak.service via systemd ...")
	if err := runSystemctl("start", SystemdServiceName); err != nil {
		return agenterrors.New(agenterrors.CodeAgentStart, "agent.startSystemd",
			"systemctl start failed (try with sudo if running as a regular user)", err)
	}
	if systemctlIsActive() {
		fmt.Println("  ✓ Service started.")
	} else {
		fmt.Println("  ! Service is not active after start — check `ekbak logs` for errors.")
	}
	fmt.Println()
	fmt.Println("    Tail logs   : ekbak logs")
	fmt.Println("    Status      : ekbak status")
	fmt.Println()
	return nil
}

// StartBackground launches the agent in the background. If a running
// instance is already present (according to the state file), it returns an
// error instead of spawning a duplicate.
//
// In systemd mode this command is refused — the user must go through
// `systemctl start ekbak` (or `ekbak start` which dispatches there)
// to avoid spawning an unmanaged parallel agent.
func StartBackground(cfg *config.Config, cfgPath string) error {
	if IsSystemd() {
		return agenterrors.New(agenterrors.CodeAgentStart, "agent.StartBackground",
			"this host runs ekbak as a systemd service — use "+
				"'sudo systemctl start ekbak' instead of 'run -bg' (the "+
				"'sudo ekbak' form fails on distros whose sudoers "+
				"secure_path omits /usr/local/bin)", nil)
	}
	return startSelfManagedBackground(cfg, cfgPath)
}

// startSelfManagedBackground is the original `run -bg` spawn-detached
// flow, used on Windows / dev / non-systemd Linux installs.
func startSelfManagedBackground(cfg *config.Config, cfgPath string) error {
	const op = "agent.startSelfManagedBackground"

	if state, err := ReadState(cfg); err == nil && state != nil && state.PID > 0 && isProcessAlive(state.PID) {
		return agenterrors.New(agenterrors.CodeAgentStart, op,
			fmt.Sprintf("agent is already running (PID %d) — use 'restart' or 'stop' first", state.PID), nil)
	}
	RemoveState(cfg)

	// Pre-flight: catch the "stale orphan / unrelated service squatting
	// on our port" case here, with a clear actionable error, instead of
	// silently spawning a detached child that dies a second later with
	// "address already in use" and leaves the user puzzling over
	// "status says STOPPED but I just started it!".
	if err := checkListenPortFree(cfg); err != nil {
		return err
	}

	fmt.Println()
	fmt.Println("╔══════════════════════════════════════════════════════════════╗")
	fmt.Println("║              ekbak — Starting in Background                 ║")
	fmt.Println("╚══════════════════════════════════════════════════════════════╝")
	fmt.Println()

	pid, err := spawnDetached(cfg, cfgPath)
	if err != nil {
		return err
	}

	time.Sleep(750 * time.Millisecond)

	if isProcessAlive(pid) {
		fmt.Printf("  ✓ Agent started (PID %d)\n", pid)
	} else {
		fmt.Printf("  ! Spawned PID %d but it is no longer running — check %s for errors.\n", pid, cfg.LogFile)
	}
	fmt.Printf("    Config : %s\n", cfgPath)
	fmt.Printf("    Logs   : %s\n", cfg.LogFile)
	fmt.Println()
	fmt.Println("    Tail logs   : ekbak logs")
	fmt.Println("    Status      : ekbak status")
	fmt.Println("    Stop        : ekbak stop")
	fmt.Println()

	return nil
}
