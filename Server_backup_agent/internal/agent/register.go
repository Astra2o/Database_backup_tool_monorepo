// Bootstrap / registration flow for Phase A.
//
//	1. Prompt for Monitool URL + activation key (or take them from flags).
//	2. Call GET /api/agent/whoami to learn this host's public IP.
//	3. Generate (or reuse) a self-signed TLS cert with that IP in the
//	   subjectAltName, compute its SHA-256 fingerprint.
//	4. Call POST /api/agent/register with the endpointUrl and the
//	   fingerprint so Monitool can TOFU-pin our cert.
//	5. Persist agentToken (JWT), monitoolSecret, agentId, hostname, and
//	   the endpoint metadata to disk.
package agent

import (
	"context"
	"net"
	"os"
	"strconv"
	"strings"
	"time"

	"server-backup-agent/internal/api"
	"server-backup-agent/internal/config"
	"server-backup-agent/internal/diskinfo"
	agenterrors "server-backup-agent/internal/errors"
	"server-backup-agent/internal/logger"
	"server-backup-agent/internal/tlscert"
)

// Register performs first-time registration with Monitool. If `url` or
// `key` are empty, the user is prompted interactively.
func Register(cfg *config.Config, cfgPath, url, key string) error {
	const op = "agent.Register"

	if url == "" || key == "" {
		var err error
		url, key, err = config.PromptRegistration()
		if err != nil {
			return err
		}
	}
	url = strings.TrimRight(url, "/")
	cfg.MonitoolURL = url

	hostname, _ := os.Hostname()
	if hostname == "" {
		hostname = "unknown-host"
	}
	cfg.Hostname = hostname

	logger.Info("Registering agent with %s as %q ...", url, hostname)

	// ── 1. Discover our public IP via whoami ─────────────────────────────────
	bootstrap := api.NewUnauthClient(url)

	whoamiCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	publicIP, err := bootstrap.Whoami(whoamiCtx)
	cancel()
	if err != nil {
		return agenterrors.New(agenterrors.CodeRegisterFailed, op,
			"failed to detect public IP via /api/agent/whoami", err)
	}
	endpointHost := strings.TrimSpace(cfg.EndpointHost)
	if endpointHost == "" {
		endpointHost = publicIP
		// Dual-stack quirk on Windows / macOS: Monitool often reports the
		// source as IPv6 loopback (::1) when reached over "localhost",
		// but our HTTPS listener defaults to 0.0.0.0 (IPv4 only). Normalise
		// to 127.0.0.1 so the endpoint is actually reachable end-to-end.
		if isIPv6Loopback(endpointHost) && isIPv4ListenAddr(cfg.ListenAddr) {
			logger.Info("Detected IPv6 loopback (%s) but listener is IPv4 — normalising to 127.0.0.1", endpointHost)
			endpointHost = "127.0.0.1"
		}
	}

	// IPv6 hosts MUST be bracketed in URLs (RFC 3986). Use net.JoinHostPort
	// which handles both IPv4 ("1.2.3.4:8443") and IPv6 ("[::1]:8443").
	endpointURL := "https://" + net.JoinHostPort(endpointHost, strconv.Itoa(cfg.ListenPort))
	logger.Info("Detected IP   : %s", publicIP)
	logger.Info("Endpoint URL  : %s", endpointURL)

	// ── 2. Generate (or reuse) self-signed TLS cert ──────────────────────────
	mat, err := tlscert.LoadOrGenerate(tlscert.GenerateOptions{
		CertPath:   cfg.TLSCertFile,
		KeyPath:    cfg.TLSKeyFile,
		CommonName: hostname,
		IPs:        uniqueStrings(publicIP, endpointHost),
		DNSNames:   []string{hostname},
		ValidFor:   10 * 365 * 24 * time.Hour,
	})
	if err != nil {
		return err
	}
	logger.Info("TLS cert      : %s", cfg.TLSCertFile)
	logger.Info("Fingerprint   : %s", mat.Fingerprint)

	// ── 3. Call register ─────────────────────────────────────────────────────
	regCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	result, err := bootstrap.Register(regCtx, api.RegisterRequest{
		ActivationKey:   key,
		Hostname:        hostname,
		EndpointURL:     endpointURL,
		CertFingerprint: mat.Fingerprint,
	})
	if err != nil {
		return err
	}

	// ── 4. Persist credentials + config ──────────────────────────────────────
	cfg.AgentID = result.AgentID

	if err := config.Save(cfgPath, cfg); err != nil {
		return agenterrors.New(agenterrors.CodeRegisterFailed, op,
			"registered but failed to save config", err)
	}
	if err := cfg.SaveToken(result.AgentToken); err != nil {
		return agenterrors.New(agenterrors.CodeRegisterFailed, op,
			"registered but failed to save agent token", err)
	}
	if err := cfg.SaveMonitoolSecret(result.MonitoolSecret); err != nil {
		return agenterrors.New(agenterrors.CodeRegisterFailed, op,
			"registered but failed to save monitool secret", err)
	}

	logger.Info("╔══════════════════════════════════════════════════════════════╗")
	logger.Info("║  Registration successful!                                   ║")
	logger.Info("╚══════════════════════════════════════════════════════════════╝")
	logger.Info("  Agent ID    : %s", result.AgentID)
	logger.Info("  Hostname    : %s", hostname)
	logger.Info("  Endpoint    : %s", endpointURL)
	logger.Info("  Token       : %s", cfg.TokenFile)
	logger.Info("  Secret      : %s", cfg.MonitoolSecretFile)
	logger.Info("  TLS cert    : %s", cfg.TLSCertFile)
	logger.Info("")

	warnIfTightTempDir(cfg)

	logger.Info("  Start the agent with: ekbak run -bg")

	return nil
}

// warnIfTightTempDir prints a heads-up at the end of registration when
// the default temp_backup_dir lives on a small/full disk while bigger
// alternatives are available on the host. Frequent cause of the very
// first backup failing with `Errcode: 28 - No space left on device`
// on cPanel boxes where '/' is small (~120 GB, mostly used) but
// '/home1' or '/mnt/*' has lots of free space.
//
// This is intentionally non-interactive: register can be invoked
// from a shell script (sudo bash -c …), and we don't want a prompt
// to wedge an automated install. The operator gets a clear hint to
// run `ekbak config` if they want to relocate.
func warnIfTightTempDir(cfg *config.Config) {
	mounts, err := diskinfo.ListUsableMounts()
	if err != nil || len(mounts) == 0 {
		return
	}
	idx, ok := diskinfo.MountContaining(mounts, cfg.TempBackupDir)
	if !ok {
		return
	}
	current := mounts[idx]

	// Look for a better alternative: significantly more free space
	// AND at least 5 GiB free in absolute terms (avoids suggesting
	// a 200 MB tmpfs over a 100 MB ext4).
	const minBytes = 5 * 1024 * 1024 * 1024
	betterIdx := -1
	var betterFree uint64
	for i, m := range mounts {
		if i == idx || m.ReadOnly {
			continue
		}
		if m.AvailBytes < minBytes {
			continue
		}
		if m.AvailBytes > betterFree && m.AvailBytes >= current.AvailBytes*3 {
			betterIdx = i
			betterFree = m.AvailBytes
		}
	}

	// Only warn when the current mount is genuinely tight OR a much
	// bigger alternative exists. Avoids noisy warnings on a fresh
	// VPS that already has 80 GB free on '/'.
	tight := current.AvailBytes < minBytes
	if !tight && betterIdx < 0 {
		return
	}

	logger.Warn("")
	logger.Warn("  ⚠ Temp dir '%s' is on mount '%s' (%s free).",
		cfg.TempBackupDir, current.Path, diskinfo.HumanBytes(current.AvailBytes))
	if betterIdx >= 0 {
		better := mounts[betterIdx]
		logger.Warn("    Mount '%s' has %s free — much more headroom for large dumps.",
			better.Path, diskinfo.HumanBytes(better.AvailBytes))
	}
	logger.Warn("    Run  'sudo -u ekbak ekbak config'  → option 6  to pick a different disk.")
	logger.Warn("")
}

func uniqueStrings(in ...string) []string {
	seen := make(map[string]bool)
	out := make([]string, 0, len(in))
	for _, s := range in {
		s = strings.TrimSpace(s)
		if s == "" || seen[s] {
			continue
		}
		seen[s] = true
		out = append(out, s)
	}
	return out
}

// isIPv6Loopback reports whether s parses as the IPv6 loopback address (::1).
func isIPv6Loopback(s string) bool {
	ip := net.ParseIP(s)
	return ip != nil && ip.To4() == nil && ip.IsLoopback()
}

// isIPv4ListenAddr reports whether the configured listen address only
// binds to IPv4 interfaces (so an IPv6-resolved endpoint URL would be
// unreachable in practice).
func isIPv4ListenAddr(addr string) bool {
	addr = strings.TrimSpace(addr)
	if addr == "" || addr == "0.0.0.0" {
		return true
	}
	if ip := net.ParseIP(addr); ip != nil && ip.To4() != nil {
		return true
	}
	return false
}
