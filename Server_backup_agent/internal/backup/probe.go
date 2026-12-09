package backup

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os/exec"
	"strconv"
	"strings"
	"time"

	"server-backup-agent/internal/api"
	"server-backup-agent/internal/config"
	agenterrors "server-backup-agent/internal/errors"
)

// DefaultProbeTimeout caps a single engine probe end-to-end. The
// caller may override via EnginesUpdateRequest.ProbeTimeoutMs.
const DefaultProbeTimeout = 5 * time.Second

// errAuthFailed is a sentinel returned by engine-specific probe
// helpers when stderr indicates a credentials problem (vs. a generic
// CLI failure). Used to differentiate `auth_failed` from `tool_error`.
var errAuthFailed = errors.New("authentication failed")

// ProbeEngine runs the full probe pipeline for a single engine and
// returns a structured result. Always returns a non-zero result —
// never panics on bad input — so the calling endpoint can serialise
// it directly into the response without nil-checks.
//
// Pipeline:
//
//  1. eng.Validate            (config_invalid)
//  2. TCP dial host:port      (tcp_unreachable)
//  3. ResolveTool             (tool_missing)
//  4. Auth-verifying query    (auth_failed | tool_error)
//  5. Server version + dbCount (best-effort, never downgrades status)
func ProbeEngine(ctx context.Context, eng api.EngineConfig, cfg *config.Config, hint string, sys SystemInfo) api.EngineProbeResult {
	start := time.Now()
	res := api.EngineProbeResult{
		Label:  eng.Label(),
		Engine: strings.ToLower(strings.TrimSpace(eng.Engine)),
		Host:   eng.Host,
		Port:   eng.Port,
	}

	defer func() {
		res.DurationMs = time.Since(start).Milliseconds()
	}()

	// ── 1. Validate config ───────────────────────────────────────────────
	if err := eng.Validate(); err != nil {
		res.Status = api.ProbeStatusConfigInvalid
		res.ErrorCode = agenterrors.CodeEngineInvalid
		res.Error = trimError(err.Error())
		return res
	}

	group := EngineGroup(eng.Engine)
	if group == "" {
		res.Status = api.ProbeStatusUnsupported
		res.ErrorCode = agenterrors.CodeBackupEngine
		res.Error = fmt.Sprintf("unsupported engine type %q (expected mysql / postgres / mongo)", eng.Engine)
		return res
	}

	// ── 2. TCP reachability ──────────────────────────────────────────────
	tcpCtx, tcpCancel := context.WithTimeout(ctx, 3*time.Second)
	defer tcpCancel()
	if err := dialEngine(tcpCtx, eng); err != nil {
		res.Status = api.ProbeStatusTCPUnreachable
		res.ErrorCode = agenterrors.CodeBackupConnFailed
		res.Error = trimError(err.Error())
		res.Hint = "Check that the database server is running and the firewall allows inbound connections on the configured port."
		return res
	}

	// ── 3. Resolve dump tool ─────────────────────────────────────────────
	toolName := primaryToolForGroup(group)
	resolved, resolveErr := ResolveTool(ctx, toolName, cfg, hint)
	res.ToolPathChanged = resolved.Persisted()
	res.ToolPreviousPath = resolved.PreviousDir
	if resolveErr != nil {
		res.Status = api.ProbeStatusToolMissing
		res.ErrorCode = agenterrors.CodeBackupToolMissing
		res.Error = trimError(resolveErr.Error())
		res.Hint = InstallHint(group, sys)
		return res
	}
	res.ToolResolved = resolved.Path
	res.ToolVersion = resolved.Version
	res.ToolDiscoveredVia = resolved.Via

	// ── 4. Auth + server detail ──────────────────────────────────────────
	authCtx, authCancel := context.WithTimeout(ctx, 4*time.Second)
	defer authCancel()
	probeOut, probeErr := runEngineProbe(authCtx, group, eng, cfg, hint)
	if probeErr != nil {
		switch {
		case errors.Is(probeErr, errAuthFailed):
			res.Status = api.ProbeStatusAuthFailed
			res.ErrorCode = agenterrors.CodeBackupAuthFailed
			res.Hint = "Verify the username and password configured for this engine."
		case errors.Is(probeErr, context.DeadlineExceeded):
			res.Status = api.ProbeStatusTimeout
			res.ErrorCode = agenterrors.CodeBackupProbeTimeout
		default:
			res.Status = api.ProbeStatusToolError
			res.ErrorCode = agenterrors.CodeBackupToolFailed
		}
		res.Error = trimError(probeErr.Error())
		return res
	}

	res.OK = true
	res.Status = api.ProbeStatusOK
	res.ServerVersion = probeOut.serverVersion
	res.DBCount = probeOut.dbCount
	return res
}

// dialEngine opens a single TCP connection to confirm host:port is
// reachable. The connection is closed immediately — we only care
// about the handshake.
func dialEngine(ctx context.Context, eng api.EngineConfig) error {
	addr := net.JoinHostPort(eng.Host, strconv.Itoa(eng.Port))
	d := &net.Dialer{}
	conn, err := d.DialContext(ctx, "tcp", addr)
	if err != nil {
		return err
	}
	_ = conn.Close()
	return nil
}

// engineProbeOutput is the success payload returned by the
// engine-specific probe helpers. Failure is signalled via the
// returned error.
type engineProbeOutput struct {
	serverVersion string
	dbCount       int
}

func runEngineProbe(ctx context.Context, group string, eng api.EngineConfig, cfg *config.Config, hint string) (engineProbeOutput, error) {
	switch group {
	case GroupMySQL:
		return probeMySQL(ctx, eng, cfg, hint)
	case GroupPostgres:
		return probePostgres(ctx, eng, cfg, hint)
	case GroupMongo:
		return probeMongo(ctx, eng, cfg, hint)
	}
	return engineProbeOutput{}, fmt.Errorf("no probe implementation for group %q", group)
}

// primaryToolForGroup returns the binary name used to test a group's
// install (the dump tool itself, since that's what the backup
// pipeline ultimately needs).
func primaryToolForGroup(group string) string {
	switch group {
	case GroupMySQL:
		return "mysql"
	case GroupPostgres:
		return "psql"
	case GroupMongo:
		return "mongodump"
	}
	return ""
}

// ── Engine-specific probe queries ───────────────────────────────────────────

func probeMySQL(ctx context.Context, eng api.EngineConfig, cfg *config.Config, hint string) (engineProbeOutput, error) {
	args := append(mysqlConnArgs(eng),
		"-N", "-B", "-e",
		"SELECT VERSION(); SHOW DATABASES;",
	)
	out, err := runResolvedCommand(ctx, "mysql", cfg, hint, args, nil)
	if err != nil {
		if isAuthError(err.Error()) {
			return engineProbeOutput{}, fmt.Errorf("%w: %s", errAuthFailed, trimError(err.Error()))
		}
		return engineProbeOutput{}, err
	}

	lines := splitNonEmptyLines(out)
	result := engineProbeOutput{}
	if len(lines) > 0 {
		result.serverVersion = "MySQL " + lines[0]
		// Remaining lines are DB names (excluding the version row).
		// Filter system DBs to give a more meaningful number.
		systemDBs := map[string]bool{
			"information_schema": true, "performance_schema": true,
			"mysql": true, "sys": true,
		}
		for _, line := range lines[1:] {
			if !systemDBs[strings.ToLower(strings.TrimSpace(line))] {
				result.dbCount++
			}
		}
	}
	return result, nil
}

func probePostgres(ctx context.Context, eng api.EngineConfig, cfg *config.Config, hint string) (engineProbeOutput, error) {
	env := []string{fmt.Sprintf("PGPASSWORD=%s", eng.Password)}
	args := []string{
		"-h", eng.Host,
		"-p", strconv.Itoa(eng.Port),
		"-U", eng.Username,
		"-d", "postgres",
		"-t", "-A", "-c",
		"SELECT version(); SELECT count(*) FROM pg_database WHERE datistemplate = false;",
	}
	out, err := runResolvedCommand(ctx, "psql", cfg, hint, args, env)
	if err != nil {
		if isAuthError(err.Error()) {
			return engineProbeOutput{}, fmt.Errorf("%w: %s", errAuthFailed, trimError(err.Error()))
		}
		return engineProbeOutput{}, err
	}
	lines := splitNonEmptyLines(out)
	result := engineProbeOutput{}
	if len(lines) > 0 {
		result.serverVersion = trimVersionBanner(lines[0])
	}
	if len(lines) > 1 {
		if n, err := strconv.Atoi(strings.TrimSpace(lines[len(lines)-1])); err == nil {
			result.dbCount = n
		}
	}
	return result, nil
}

func probeMongo(ctx context.Context, eng api.EngineConfig, cfg *config.Config, hint string) (engineProbeOutput, error) {
	// Use mongosh if available; mongo (legacy) fallback. mongodump
	// has a --version flag we rely on for tool resolution but no
	// native ping, so we delegate the auth check to mongosh.
	evalScript := "JSON.stringify({version: db.version(), dbs: db.adminCommand({ listDatabases: 1 }).databases.length})"
	base := mongoConnArgs(eng)
	args := append(append([]string{}, base...),
		"--quiet",
		"--eval", evalScript,
	)

	out, err := runResolvedCommand(ctx, "mongosh", cfg, hint, args, nil)
	if err != nil {
		// Try the legacy mongo shell as a fallback.
		out, err = runResolvedCommand(ctx, "mongo", cfg, hint, args, nil)
	}
	if err != nil {
		// Last resort: confirm mongodump can authenticate using its
		// own --dryRun. This is slower but guarantees the tool the
		// backup actually uses works end-to-end.
		dumpArgs := append(append([]string{}, base...),
			"--quiet",
			"--archive=/dev/null",
			"--gzip",
			"--db=admin",
		)
		if _, dumpErr := runResolvedCommand(ctx, "mongodump", cfg, hint, dumpArgs, nil); dumpErr != nil {
			if isAuthError(dumpErr.Error()) {
				return engineProbeOutput{}, fmt.Errorf("%w: %s", errAuthFailed, trimError(dumpErr.Error()))
			}
			return engineProbeOutput{}, dumpErr
		}
		return engineProbeOutput{}, nil
	}

	result := engineProbeOutput{}
	out = strings.TrimSpace(out)
	if out != "" {
		// Try to parse the JSON-shaped eval output. Fall back to
		// regex-style extraction for older mongo shells that print
		// "MongoDB server version: X.Y.Z".
		if v := extractKey(out, "version"); v != "" {
			result.serverVersion = "MongoDB " + v
		}
		if n := extractKey(out, "dbs"); n != "" {
			if c, err := strconv.Atoi(n); err == nil {
				result.dbCount = c
			}
		}
	}
	return result, nil
}

// ── Helpers ─────────────────────────────────────────────────────────────────

func parseAuthSourceOrAdmin(authOpts *string) string {
	if src := parseAuthSource(authOpts); src != "" {
		return src
	}
	return "admin"
}

// mongoConnArgs builds the host/port (+ optional credentials) prefix
// used by mongosh/mongo/mongodump during probing. Authentication args
// are emitted only when a password is configured — mongo without
// `--auth` accepts unauthenticated connections, and shipping
// `-u "" -p ""` would force SCRAM and fail.
func mongoConnArgs(eng api.EngineConfig) []string {
	args := []string{
		"--host", eng.Host,
		"--port", strconv.Itoa(eng.Port),
	}
	if eng.Password != "" {
		args = append(args,
			"-u", eng.Username,
			"-p", eng.Password,
			"--authenticationDatabase", parseAuthSourceOrAdmin(eng.AuthOptions),
		)
	}
	return args
}

func splitNonEmptyLines(s string) []string {
	var out []string
	for _, line := range strings.Split(s, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		out = append(out, line)
	}
	return out
}

func trimVersionBanner(line string) string {
	// PostgreSQL version() returns something like
	// "PostgreSQL 16.2 on x86_64-pc-linux-gnu, ..."
	// We keep the first 3 fields for brevity.
	parts := strings.SplitN(line, " on ", 2)
	return strings.TrimSpace(parts[0])
}

func trimError(s string) string {
	const max = 256
	s = strings.TrimSpace(s)
	if len(s) > max {
		s = s[:max] + "..."
	}
	return s
}

// extractKey pulls a string value from a flat JSON-ish blob without
// importing encoding/json. Tolerant of trailing commas / whitespace.
func extractKey(s, key string) string {
	idx := strings.Index(s, `"`+key+`"`)
	if idx < 0 {
		return ""
	}
	rest := s[idx+len(key)+2:]
	colon := strings.Index(rest, ":")
	if colon < 0 {
		return ""
	}
	rest = strings.TrimSpace(rest[colon+1:])
	if strings.HasPrefix(rest, `"`) {
		end := strings.Index(rest[1:], `"`)
		if end < 0 {
			return ""
		}
		return rest[1 : 1+end]
	}
	// numeric value — read until comma or closing brace.
	end := strings.IndexAny(rest, ",}")
	if end < 0 {
		end = len(rest)
	}
	return strings.TrimSpace(rest[:end])
}

// isAuthError pattern-matches common credential-rejection messages
// across the supported tools.
func isAuthError(stderr string) bool {
	s := strings.ToLower(stderr)
	keywords := []string{
		"access denied",          // MySQL
		"authentication failed",  // MongoDB
		"password authentication failed", // Postgres
		"role does not exist",    // Postgres (wrong user)
		"login failed",           // SQL Server
		"auth failed",            // generic
		"bad auth",               // generic
		"no password supplied",   // Postgres (often when PGPASSWORD missing)
	}
	for _, kw := range keywords {
		if strings.Contains(s, kw) {
			return true
		}
	}
	return false
}

// runResolvedCommand executes a CLI tool by first looking it up via
// the layered ResolveTool, then dispatching exec.CommandContext on
// the resolved absolute path. Returns trimmed stdout on success.
//
// This is the canonical replacement for the package-private
// runCommand helper in mysql.go — every dump / probe call should go
// through here so the tool path cache stays warm.
func runResolvedCommand(ctx context.Context, name string, cfg *config.Config, hint string, args []string, env []string) (string, error) {
	resolved, err := ResolveTool(ctx, name, cfg, hint)
	if err != nil {
		return "", err
	}
	return runCommandAt(ctx, resolved.Path, args, env)
}

// runCommandAt is the low-level exec wrapper — accepts an absolute
// path so the caller has already settled where the binary lives. Kept
// separate from runResolvedCommand so quick `--version` style calls
// (which already know the path) can skip the resolver loop.
func runCommandAt(ctx context.Context, toolPath string, args []string, env []string) (string, error) {
	cmd := exec.CommandContext(ctx, toolPath, args...)
	if len(env) > 0 {
		cmd.Env = append(cmd.Environ(), env...)
	}
	var stdout, stderr strings.Builder
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	if err := cmd.Run(); err != nil {
		return "", fmt.Errorf("%s failed: %w (stderr: %s)", toolPath, err, strings.TrimSpace(stderr.String()))
	}
	return strings.TrimSpace(stdout.String()), nil
}

// runResolvedCommandStream is the streaming counterpart to
// runResolvedCommand. It resolves the binary via ResolveTool, then
// pipes the child's stdout directly into `stdout` instead of
// buffering it in memory. Used by dump paths that need to feed
// gigabytes of output through a gzip.Writer without materialising
// the raw stream on disk or in RAM.
//
// stderr is still buffered (it's small — tool log lines and warnings)
// and surfaced in the returned error so failures stay debuggable.
func runResolvedCommandStream(ctx context.Context, name string, cfg *config.Config, hint string, args []string, env []string, stdout io.Writer) error {
	resolved, err := ResolveTool(ctx, name, cfg, hint)
	if err != nil {
		return err
	}
	return runCommandAtStream(ctx, resolved.Path, args, env, stdout)
}

// runCommandAtStream is the streaming low-level exec wrapper. The
// caller owns `stdout` (typically a *gzip.Writer wrapping a file).
// We do NOT close it here — gzip writers need an explicit Close to
// flush their trailer, and the file underneath needs Close too;
// both are the caller's responsibility.
func runCommandAtStream(ctx context.Context, toolPath string, args []string, env []string, stdout io.Writer) error {
	cmd := exec.CommandContext(ctx, toolPath, args...)
	if len(env) > 0 {
		cmd.Env = append(cmd.Environ(), env...)
	}
	var stderr strings.Builder
	cmd.Stdout = stdout
	cmd.Stderr = &stderr

	if err := cmd.Run(); err != nil {
		return fmt.Errorf("%s failed: %w (stderr: %s)", toolPath, err, strings.TrimSpace(stderr.String()))
	}
	return nil
}
