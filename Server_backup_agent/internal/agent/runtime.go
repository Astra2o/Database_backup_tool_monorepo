// Runtime mode detection — chooses between the PID-file based
// self-managed daemon and the systemd-managed service install.
//
// When `ekbak` is installed via scripts/install-linux.sh the systemd
// unit file at `/etc/systemd/system/ekbak.service` is created and the
// agent runs under the `ekbak` system user with
// `WorkingDirectory=/var/lib/ekbak`. In that environment the CLI
// commands `status`, `stop`, `restart`, `start`, and `logs` are far
// more useful when they delegate to `systemctl`/`journalctl` instead
// of poking at their own PID file — which, when invoked from a
// regular user's shell, resolves to the wrong directory and reports
// "STOPPED" even though the service is running.
//
// Detection is fully automatic: if all three conditions hold (Linux
// host, unit file present, systemctl on PATH) the runtime switches
// to ModeSystemd. Otherwise it stays in ModeSelfManaged, which is
// the original `ekbak run -bg` workflow used on Windows and during
// local development.
package agent

import (
	"bytes"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strings"
)

// SystemdUnitPath is the install location written by
// scripts/install-linux.sh. Its presence is the primary signal that
// this host is in systemd-managed mode.
const SystemdUnitPath = "/etc/systemd/system/ekbak.service"

// SystemdServiceName is the unit name (without the .service suffix)
// used in every systemctl/journalctl invocation.
const SystemdServiceName = "ekbak"

// SystemdConfigPath is the canonical config.json location used by the
// systemd unit (matches DATA_DIR in scripts/install-linux.sh).
const SystemdConfigPath = "/var/lib/ekbak/config.json"

// RuntimeMode tells the agent how its lifecycle is being managed.
type RuntimeMode int

const (
	// ModeSelfManaged is the original `ekbak run -bg` workflow: a
	// PID file written to ek-backup-agent/agent.pid, status/stop/
	// restart driven by signal delivery to that PID. Used on Windows
	// and on Linux hosts where the systemd unit is not installed.
	ModeSelfManaged RuntimeMode = iota

	// ModeSystemd is the production install: systemd owns the
	// agent's lifecycle and ekbak's status/start/stop/restart/logs
	// commands delegate to systemctl + journalctl.
	ModeSystemd
)

// DetectMode reports the install mode for the current host.
// All three checks must succeed for ModeSystemd:
//
//  1. GOOS == "linux"       — Windows / macOS are always self-managed
//  2. unit file exists      — installer ran on this box
//  3. systemctl on $PATH    — distro actually uses systemd
//
// Any failure falls back to ModeSelfManaged so the original CLI
// keeps working on dev machines, containers, and non-systemd
// Linux distributions.
func DetectMode() RuntimeMode {
	if runtime.GOOS != "linux" {
		return ModeSelfManaged
	}
	if _, err := os.Stat(SystemdUnitPath); err != nil {
		return ModeSelfManaged
	}
	if _, err := exec.LookPath("systemctl"); err != nil {
		return ModeSelfManaged
	}
	return ModeSystemd
}

// IsSystemd is a shortcut for DetectMode() == ModeSystemd.
func IsSystemd() bool {
	return DetectMode() == ModeSystemd
}

// IsSystemdManagedInvocation reports whether the current ekbak process
// was spawned by systemd as a service (vs. a human typing `ekbak run`
// at a shell on the same host).
//
// We check several signals because not every systemd version exposes
// the same hints — and ekbak deliberately supports CentOS 7 / RHEL 7
// (systemd 219), which predates the modern env vars:
//
//  1. INVOCATION_ID  — set for every spawned unit since systemd v232.
//  2. JOURNAL_STREAM — set when StandardOutput/Error is `journal`,
//                       since systemd v231.
//  3. PPID == 1      — services with Type=simple (our case) are spawned
//                       as direct children of PID 1. On systemd hosts
//                       PID 1 is systemd, so a `ekbak run` typed at a
//                       login shell will have PPID == shell PID, not 1.
//
// Any one of these is treated as proof we're under systemd's control,
// which keeps the guard in RunOrRegisterInteractively working on every
// systemd version we support without breaking the supervised service
// on old distros where INVOCATION_ID is empty.
func IsSystemdManagedInvocation() bool {
	if os.Getenv("INVOCATION_ID") != "" {
		return true
	}
	if os.Getenv("JOURNAL_STREAM") != "" {
		return true
	}
	if os.Getppid() == 1 {
		return true
	}
	return false
}

// runSystemctl invokes `systemctl <args>` and streams its stdout +
// stderr straight through to the caller's terminal. Used by the
// state-changing commands (start / stop / restart) in systemd mode.
//
// On non-root invocations systemctl handles its own authentication:
// desktop distros pop a polkit dialog; headless servers print
// "Interactive authentication required" and exit non-zero. In the
// latter case the user simply re-runs with `sudo`. The error is
// surfaced verbatim from systemctl — no need for ekbak to wrap it.
func runSystemctl(args ...string) error {
	cmd := exec.Command("systemctl", args...)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	cmd.Stdin = os.Stdin
	return cmd.Run()
}

// systemctlShow runs `systemctl show ekbak` for the given properties
// and returns them as a key→value map. Used by the status command
// to render PID / uptime / memory without shelling out repeatedly.
//
// Properties that don't exist (e.g. MemoryCurrent on cgroups-v1 hosts
// where accounting isn't enabled) are simply absent from the result
// map; the caller treats them as empty strings.
func systemctlShow(props ...string) (map[string]string, error) {
	args := []string{"show", SystemdServiceName}
	for _, p := range props {
		args = append(args, "-p", p)
	}
	cmd := exec.Command("systemctl", args...)
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("systemctl show failed: %w (output: %s)", err, strings.TrimSpace(out.String()))
	}

	result := map[string]string{}
	for _, line := range strings.Split(out.String(), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		eq := strings.IndexByte(line, '=')
		if eq < 0 {
			continue
		}
		key := strings.TrimSpace(line[:eq])
		val := strings.TrimSpace(line[eq+1:])
		result[key] = val
	}
	return result, nil
}

// systemctlIsActive returns true iff `systemctl is-active --quiet
// ekbak` exits 0. Cheap probe used by status and by the
// StartBackground guard against double-starting.
func systemctlIsActive() bool {
	cmd := exec.Command("systemctl", "is-active", "--quiet", SystemdServiceName)
	return cmd.Run() == nil
}

// runJournalctl runs `journalctl -u ekbak <args>` with the caller's
// terminal attached. Used by the logs command in systemd mode.
//
// `-n <lines>` sets the initial backfill (matching pm2-style `logs
// -lines`), `-f` follows live (default), and `--no-pager` is added
// implicitly when not following so non-interactive consumers don't
// get blocked by `less`.
func runJournalctl(args ...string) error {
	full := append([]string{"-u", SystemdServiceName}, args...)
	cmd := exec.Command("journalctl", full...)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	cmd.Stdin = os.Stdin
	return cmd.Run()
}
