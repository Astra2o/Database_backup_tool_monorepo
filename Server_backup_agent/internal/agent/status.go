// Implementation of the `status` command: a pm2-style snapshot of the
// running agent.
//
// In systemd-managed installs (see DetectMode in runtime.go), the
// snapshot is sourced from systemctl so the report reflects the
// actual service-managed process — not whatever stale agent.pid
// happens to be present in the caller's CWD.
package agent

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"strconv"
	"time"

	"server-backup-agent/internal/config"
)

// Status prints a one-shot status report. Dispatches to the systemd
// or self-managed implementation based on DetectMode().
func Status(cfg *config.Config, cfgPath string) error {
	if IsSystemd() {
		return statusSystemd(cfg, cfgPath)
	}
	return statusSelfManaged(cfg, cfgPath)
}

// statusSelfManaged is the original PID-file based status report,
// used on Windows / dev / non-systemd Linux installs.
func statusSelfManaged(cfg *config.Config, cfgPath string) error {
	state, _ := ReadState(cfg)

	running := state != nil && state.PID > 0 && isProcessAlive(state.PID)

	statusBadge := "● STOPPED"
	if running {
		statusBadge = "● RUNNING"
	}

	fmt.Println()
	fmt.Println("╔══════════════════════════════════════════════════════════════╗")
	fmt.Println("║                      ekbak — Status                         ║")
	fmt.Println("╚══════════════════════════════════════════════════════════════╝")
	fmt.Println()
	fmt.Printf("  Status        : %s\n", statusBadge)

	if running {
		fmt.Printf("  PID           : %d\n", state.PID)
		if !state.StartedAt.IsZero() {
			uptime := time.Since(state.StartedAt).Round(time.Second)
			fmt.Printf("  Started At    : %s\n", state.StartedAt.Local().Format("2006-01-02 15:04:05 MST"))
			fmt.Printf("  Uptime        : %s\n", uptime)
		}
		if state.Version != "" {
			fmt.Printf("  Version       : %s\n", state.Version)
		}
		if state.ConfigPath != "" && state.ConfigPath != cfgPath {
			fmt.Printf("  Active Config : %s (running instance)\n", state.ConfigPath)
		}
	} else if state != nil && state.PID > 0 {
		fmt.Printf("  Last PID      : %d (not alive — stale state file)\n", state.PID)
	}

	printConfigBlock(cfg, cfgPath)

	fmt.Println()
	if running {
		fmt.Println("  Tail logs   : ekbak logs")
		fmt.Println("  Restart     : ekbak restart")
		fmt.Println("  Stop        : ekbak stop")
	} else {
		fmt.Println("  Start in bg : ekbak run -bg")
		fmt.Println("  Start in fg : ekbak run")
	}
	fmt.Println()
	return nil
}

// statusSystemd renders the status snapshot from `systemctl show`
// output. Works for every user regardless of CWD: read access to the
// unit's runtime properties is granted to everyone by default.
//
// If config.json was not readable (regular user without sudo can't
// read /var/lib/ekbak/config.json mode 0640), the AgentID/Hostname
// section is silently skipped and a hint is printed at the bottom.
func statusSystemd(cfg *config.Config, cfgPath string) error {
	active := systemctlIsActive()
	statusBadge := "● STOPPED (systemd-managed)"
	if active {
		statusBadge = "● RUNNING (systemd-managed)"
	}

	props, _ := systemctlShow(
		"ActiveState",
		"SubState",
		"LoadState",
		"MainPID",
		"ActiveEnterTimestamp",
		"MemoryCurrent",
		"FragmentPath",
		"UnitFileState",
	)

	fmt.Println()
	fmt.Println("╔══════════════════════════════════════════════════════════════╗")
	fmt.Println("║                      ekbak — Status                         ║")
	fmt.Println("╚══════════════════════════════════════════════════════════════╝")
	fmt.Println()
	fmt.Printf("  Status        : %s\n", statusBadge)

	if active {
		if pid := props["MainPID"]; pid != "" && pid != "0" {
			fmt.Printf("  PID           : %s\n", pid)
		}
		if ts := props["ActiveEnterTimestamp"]; ts != "" {
			// systemd format: "Mon 2026-06-08 16:36:21 IST"
			if started, err := parseSystemdTimestamp(ts); err == nil {
				uptime := time.Since(started).Round(time.Second)
				fmt.Printf("  Started At    : %s\n", started.Local().Format("2006-01-02 15:04:05 MST"))
				fmt.Printf("  Uptime        : %s\n", uptime)
			} else {
				fmt.Printf("  Started At    : %s\n", ts)
			}
		}
		if mem := props["MemoryCurrent"]; mem != "" && mem != "[not set]" {
			if bytes, err := strconv.ParseUint(mem, 10, 64); err == nil {
				fmt.Printf("  Memory        : %s\n", humanBytes(bytes))
			}
		}
	}
	if a, b := props["ActiveState"], props["SubState"]; a != "" || b != "" {
		fmt.Printf("  Service State : %s / %s\n", nz(a), nz(b))
	}
	if u := props["FragmentPath"]; u != "" {
		fmt.Printf("  Unit          : %s\n", u)
	} else {
		fmt.Printf("  Unit          : %s\n", SystemdUnitPath)
	}
	if ufs := props["UnitFileState"]; ufs != "" {
		fmt.Printf("  Boot          : %s\n", ufs)
	}

	// Detect the "config.json was not readable as this user" case once,
	// so the rest of the rendering can suppress misleading lines that
	// would otherwise be derived from a synthetic NewDefault() config
	// (e.g. "Token: ✗ not registered" pointing at a relative default
	// path that doesn't exist in the current CWD). The agent IS in
	// fact registered — systemctl wouldn't report "active (running)"
	// otherwise — but only the ekbak system user can confirm it.
	cfgUnreadable := cfg.AgentID == "" && cfg.MonitoolURL == ""

	if !cfgUnreadable {
		printConfigBlock(cfg, cfgPath)
	} else {
		fmt.Println()
		fmt.Println("  Note          : config.json was not readable as the current user.")
		fmt.Println("                  Re-run with `sudo` to see full configuration details.")
		if active {
			fmt.Println("                  Registration state: ✓ active service implies registered.")
		}
	}

	fmt.Println()
	// Suggest `sudo systemctl ...` rather than `sudo ekbak ...` because
	// many distros (RHEL/CentOS/Rocky/Alma/etc.) ship with a sudoers
	// `secure_path` that omits /usr/local/bin, so `sudo ekbak` fails
	// with "command not found" even when `ekbak` works in the user's
	// own shell. systemctl is in /usr/bin on every systemd distro and
	// is therefore always reachable via sudo.
	if active {
		fmt.Println("  Tail logs     : ekbak logs                       (or: sudo journalctl -u ekbak -f)")
		fmt.Println("  Restart       : sudo systemctl restart ekbak     (or: sudo /usr/local/bin/ekbak restart)")
		fmt.Println("  Stop          : sudo systemctl stop ekbak        (or: sudo /usr/local/bin/ekbak stop)")
	} else {
		fmt.Println("  Start         : sudo systemctl start ekbak       (or: sudo /usr/local/bin/ekbak start)")
		fmt.Println("  Tail logs     : ekbak logs                       (or: sudo journalctl -u ekbak -f)")
	}
	fmt.Println()
	return nil
}

// printConfigBlock prints the agent's configuration metadata that is
// shared between both status implementations.
func printConfigBlock(cfg *config.Config, cfgPath string) {
	fmt.Println()
	if cfgPath != "" {
		fmt.Printf("  Config File   : %s\n", cfgPath)
	}
	if cfg.MonitoolURL != "" {
		fmt.Printf("  Monitool URL  : %s\n", cfg.MonitoolURL)
	}
	if cfg.AgentID != "" {
		fmt.Printf("  Agent ID      : %s\n", cfg.AgentID)
	}
	if cfg.Hostname != "" {
		fmt.Printf("  Hostname      : %s\n", cfg.Hostname)
	}
	if cfg.ListenPort > 0 {
		fmt.Printf("  Listen        : %s:%d (HTTPS)\n", cfg.ListenAddr, cfg.ListenPort)
	}
	if cfg.EndpointHost != "" {
		fmt.Printf("  Endpoint Host : %s (override)\n", cfg.EndpointHost)
	}
	if cfg.LogFile != "" {
		fmt.Printf("  Log File      : %s\n", cfg.LogFile)
	}
	if cfg.ChunkSizeBytes > 0 {
		fmt.Printf("  Chunk Size    : %d bytes\n", cfg.ChunkSizeBytes)
	}
	if cfg.TLSCertFile != "" {
		fmt.Printf("  TLS Cert      : %s\n", cfg.TLSCertFile)
	}
	if cfg.TokenFile != "" {
		fmt.Printf("  Token         : %s (%s)\n", credentialState(cfg.TokenFile, cfg.HasToken()), cfg.TokenFile)
	}
	if cfg.MonitoolSecretFile != "" {
		fmt.Printf("  Inbound Secret: %s (%s)\n", credentialState(cfg.MonitoolSecretFile, cfg.HasMonitoolSecret()), cfg.MonitoolSecretFile)
	}
}

// credentialState describes a token / secret file's visibility to the
// current process in a way that doesn't mislead the operator. The
// HasToken / HasMonitoolSecret helpers in package config return false
// on ANY error, including permission errors — but "I don't have
// permission to read this file" is very different from "this agent
// has not been registered yet". On a systemd-managed install the
// token sits under /var/lib/ekbak/ek-backup-agent/.agent_token (mode
// 0600, owner ekbak) so a regular user running `ekbak status` would
// otherwise see "✗ not registered" even though the agent is happily
// registered and the systemd service is active.
func credentialState(path string, hasContent bool) string {
	if hasContent {
		return "present"
	}
	info, err := os.Stat(path)
	switch {
	case err == nil && info.Size() > 0:
		return "unreadable as current user (try sudo)"
	case err == nil:
		return "✗ empty (re-run register)"
	case errors.Is(err, fs.ErrPermission):
		return "unreadable as current user (try sudo)"
	case errors.Is(err, fs.ErrNotExist):
		return "✗ not registered"
	default:
		return fmt.Sprintf("? (stat failed: %v)", err)
	}
}

// parseSystemdTimestamp parses the timestamp format emitted by
// `systemctl show -p ActiveEnterTimestamp`, e.g.
// "Mon 2026-06-08 16:36:21 IST". Returns the time and a parse error.
func parseSystemdTimestamp(s string) (time.Time, error) {
	// Drop the weekday prefix to keep the layout stable across locales.
	if len(s) > 4 && s[3] == ' ' {
		s = s[4:]
	}
	layouts := []string{
		"2006-01-02 15:04:05 MST",
		"2006-01-02 15:04:05 -0700",
	}
	var lastErr error
	for _, layout := range layouts {
		if t, err := time.Parse(layout, s); err == nil {
			return t, nil
		} else {
			lastErr = err
		}
	}
	return time.Time{}, lastErr
}

// humanBytes formats a byte count as "23.0 MB" / "1.2 GB" / etc.
// Used in the systemd status block for MemoryCurrent.
func humanBytes(b uint64) string {
	const unit = 1024
	if b < unit {
		return fmt.Sprintf("%d B", b)
	}
	div, exp := uint64(unit), 0
	for n := b / unit; n >= unit; n /= unit {
		div *= unit
		exp++
	}
	return fmt.Sprintf("%.1f %ciB", float64(b)/float64(div), "KMGTPE"[exp])
}

// nz returns s or "—" if s is empty. Keeps the output table aligned.
func nz(s string) string {
	if s == "" {
		return "—"
	}
	return s
}
