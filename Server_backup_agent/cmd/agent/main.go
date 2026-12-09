// ekbak — main entrypoint (Phase A, push model).
//
// Usage:
//
//	ekbak [command] [flags]
//
// Commands:
//
//	register  Register the agent with Monitool (interactive or via flags)
//	config    Interactively edit settings in config.json
//	run       Start the agent (HTTPS server + reconnect; use -bg to detach)
//	start     Start the agent (systemd mode → systemctl start; self-managed → run -bg)
//	restart   Stop the running agent and relaunch it
//	stop      Stop the running agent
//	status    Print a pm2-style status snapshot
//	logs      Tail the agent log file / journal
//	version   Print version information
//
// Systemd-aware dispatch:
//
//   On a Linux host where the systemd unit /etc/systemd/system/ekbak.service
//   is installed, the status / stop / restart / start / logs commands
//   automatically delegate to systemctl + journalctl. See
//   internal/agent/runtime.go::DetectMode for the detection rules.
package main

import (
	"flag"
	"fmt"
	"os"

	"server-backup-agent/internal/agent"
	"server-backup-agent/internal/config"
	"server-backup-agent/internal/logger"
)

var (
	Version   = "1.0.0"
	BuildDate = "dev"
	GitCommit = "none"
)

func main() {
	var configPath string
	flag.StringVar(&configPath, "config", config.DefaultConfigFile, "Path to config.json")
	flag.Usage = printUsage
	flag.Parse()

	args := flag.Args()
	command := "run"
	var cmdArgs []string
	if len(args) > 0 {
		command = args[0]
		cmdArgs = args[1:]
	}

	if command == "version" {
		fmt.Printf("ekbak v%s (built %s, commit %s)\n", Version, BuildDate, GitCommit)
		return
	}

	// On systemd-managed hosts, default the config path to the canonical
	// install location so every command — including the very first
	// `ekbak register` invocation, which runs BEFORE config.json
	// exists — finds (or creates) the file under /var/lib/ekbak
	// instead of resolving "config.json" against the caller's CWD
	// (typically /root, which the unprivileged ekbak user cannot read).
	// Explicit -config arguments are respected and skip this override.
	configExplicit := false
	flag.Visit(func(f *flag.Flag) {
		if f.Name == "config" {
			configExplicit = true
		}
	})
	if !configExplicit && configPath == config.DefaultConfigFile && agent.IsSystemd() {
		configPath = agent.SystemdConfigPath
	}

	// Lightweight commands delegate to systemctl/journalctl in systemd
	// mode and only read state — they should not create or write the
	// agent's log file. config.Load failures here are non-fatal: a
	// regular user without read access to /var/lib/ekbak/config.json
	// can still run `ekbak status` and see the systemd-derived view.
	lightweight := isLightweightCmd(command)

	cfg, err := config.Load(configPath)
	if err != nil {
		if lightweight {
			cfg = config.NewDefault()
		} else {
			fmt.Fprintf(os.Stderr, "Error: %v\n", err)
			os.Exit(1)
		}
	}

	// Only initialise the file logger for commands that actually run
	// the agent loop or persist state (run / register / config). The
	// lightweight CLI commands fall back to the stderr-only logger
	// that logger.Get() returns when the global is nil.
	//
	// On systemd-managed invocations we deliberately drop the file
	// path so the logger is stdout-only. systemd captures stdout
	// into the journal (StandardOutput=journal in ekbak.service),
	// and `ekbak logs` already reads from `journalctl -u ekbak` in
	// systemd mode (see internal/agent/logs.go), so a parallel
	// agent.log on disk would be 100% duplication. Self-managed
	// invocations (Windows / dev / non-systemd Linux) keep the
	// file path so `ekbak logs` has something to tail.
	if !lightweight {
		logOpts := logger.Options{
			FilePath: cfg.LogFile,
			Level:    logger.ParseLevel(cfg.LogLevel),
		}
		if agent.IsSystemdManagedInvocation() {
			logOpts.FilePath = ""
		}
		if err := logger.Init(logOpts); err != nil {
			fmt.Fprintf(os.Stderr, "Error initializing logger: %v\n", err)
			os.Exit(1)
		}
		defer logger.Get().Close()
	}

	agent.Version = Version

	switch command {
	case "register":
		handleRegister(cfg, configPath, cmdArgs)

	case "config":
		if err := agent.Configure(cfg, configPath); err != nil {
			logger.Error("%v", err)
			os.Exit(1)
		}

	case "run":
		handleRun(cfg, configPath, cmdArgs)

	case "start":
		if err := agent.Start(cfg, configPath); err != nil {
			fmt.Fprintf(os.Stderr, "Error: %v\n", err)
			os.Exit(1)
		}

	case "restart":
		if err := agent.Restart(cfg, configPath); err != nil {
			fmt.Fprintf(os.Stderr, "Error: %v\n", err)
			os.Exit(1)
		}

	case "stop":
		if err := agent.Stop(cfg); err != nil {
			fmt.Fprintf(os.Stderr, "Error: %v\n", err)
			os.Exit(1)
		}

	case "status":
		if err := agent.Status(cfg, configPath); err != nil {
			fmt.Fprintf(os.Stderr, "Error: %v\n", err)
			os.Exit(1)
		}

	case "logs":
		handleLogs(cfg, cmdArgs)

	default:
		fmt.Fprintf(os.Stderr, "Unknown command: %s\n\n", command)
		printUsage()
		os.Exit(1)
	}
}

// isLightweightCmd returns true for CLI commands that should not
// init the file logger or treat missing/unreadable config as fatal.
// These commands either delegate to systemctl/journalctl in systemd
// mode or just print read-only info.
func isLightweightCmd(cmd string) bool {
	switch cmd {
	case "status", "stop", "restart", "start", "logs":
		return true
	}
	return false
}

func handleRegister(cfg *config.Config, configPath string, args []string) {
	regFlags := flag.NewFlagSet("register", flag.ExitOnError)
	url := regFlags.String("url", "", "Monitool base URL (e.g. https://monitool.example.com)")
	key := regFlags.String("key", "", "Activation key (e.g. AGENT-XXXX-XXXX-XXXX)")
	_ = regFlags.Parse(args)

	if err := agent.Register(cfg, configPath, *url, *key); err != nil {
		logger.Error("%v", err)
		os.Exit(1)
	}
}

func handleRun(cfg *config.Config, configPath string, args []string) {
	runFlags := flag.NewFlagSet("run", flag.ExitOnError)
	bg := runFlags.Bool("bg", false, "Run agent in the background (detached from this shell)")
	_ = runFlags.Parse(args)

	if *bg {
		if err := agent.StartBackground(cfg, configPath); err != nil {
			fmt.Fprintf(os.Stderr, "Error: %v\n", err)
			os.Exit(1)
		}
		return
	}

	if err := agent.RunOrRegisterInteractively(cfg, configPath); err != nil {
		logger.Error("%v", err)
		os.Exit(1)
	}
}

func handleLogs(cfg *config.Config, args []string) {
	logFlags := flag.NewFlagSet("logs", flag.ExitOnError)
	lines := logFlags.Int("lines", 50, "Number of trailing lines to print before following")
	noFollow := logFlags.Bool("no-follow", false, "Print last lines and exit (don't follow)")
	_ = logFlags.Parse(args)

	if err := agent.Logs(cfg, *lines, !*noFollow); err != nil {
		fmt.Fprintf(os.Stderr, "Error: %v\n", err)
		os.Exit(1)
	}
}

func printUsage() {
	fmt.Fprintf(os.Stderr, `
╔══════════════════════════════════════════════════════════════╗
║                      ekbak v%s                          ║
║                 (ek backup agent)                            ║
╚══════════════════════════════════════════════════════════════╝

Usage:
  ekbak [command] [flags]

Commands:
  register    Register agent with Monitool (interactive or via --url/--key)
              Generates a self-signed TLS cert and registers its
              fingerprint + endpoint URL with Monitool.
  config      Edit settings in config.json one-by-one (interactive menu)
  run         Start the agent in the foreground (Ctrl+C to stop)
              Add  -bg  to spawn detached into the background.
  start       Bring the agent online (systemd mode → systemctl start;
              self-managed mode → equivalent to 'run -bg')
  restart     Restart the agent (systemd: systemctl restart; otherwise
              kill running PID and spawn a fresh background process)
  stop        Stop the agent (systemd: systemctl stop; otherwise
              SIGTERM the running PID)
  status      Print a pm2-style status snapshot (PID, uptime, etc.)
              In systemd mode the snapshot is sourced from systemctl.
  logs        Tail the agent log (systemd: journalctl -u ekbak;
              otherwise tail the agent.log file).
              Add  --no-follow  to print last lines and exit.
  version     Print version information

Global Flags:
  -config string   Path to config.json (default "%s"; auto-overridden to
                   /var/lib/ekbak/config.json on systemd-managed installs)

Registration Flags (register):
  -url string      Monitool base URL
  -key string      Activation key

Run Flags (run):
  -bg              Run detached in the background (refused in systemd mode)

Log Flags (logs):
  -lines int       Trailing lines to print first (default 50)
  -no-follow       Print last lines and exit, don't follow

Examples:
  # First-time interactive registration (run from /var/lib/ekbak as ekbak user)
  sudo bash -c 'cd /var/lib/ekbak && sudo -u ekbak /usr/local/bin/ekbak register'

  # Day-to-day operations on a systemd-managed server
  ekbak status            # any user, any CWD
  ekbak logs              # any user, any CWD (follows journalctl)
  sudo ekbak start
  sudo ekbak restart
  sudo ekbak stop

  # Self-managed daemon on Windows / dev Linux
  ekbak run -bg
  ekbak status
  ekbak logs
  ekbak stop

`, Version, config.DefaultConfigFile)
}
