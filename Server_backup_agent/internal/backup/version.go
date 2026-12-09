package backup

import (
	"context"
	"os/exec"
	"regexp"
	"strings"
	"time"
)

// versionPattern matches typical "X.Y" or "X.Y.Z" version strings,
// optionally followed by a -tag (e.g. "-MariaDB", "rc1").
var versionPattern = regexp.MustCompile(`(\d+\.\d+(?:\.\d+)?(?:[\-+][A-Za-z0-9.\-]+)?)`)

// DetectVersion runs `<toolPath> --version` (or `-version` as a
// fallback) and returns the first plausible version string from the
// combined stdout/stderr output. An empty string means the tool ran
// but the output was unparseable; an error means the tool itself
// failed (file not found, exit code != 0, timeout).
//
// 2-second timeout is plenty for a `--version` flag — anything slower
// is almost certainly a wrong binary.
func DetectVersion(ctx context.Context, toolPath string) (string, error) {
	if toolPath == "" {
		return "", &exec.Error{Name: toolPath, Err: exec.ErrNotFound}
	}

	subCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()

	out, err := runVersion(subCtx, toolPath, "--version")
	if err != nil {
		// Try the single-dash form some older tools still use
		// (psql 7.x, mongo 3.x). If that also fails, surface the
		// original error.
		if alt, altErr := runVersion(subCtx, toolPath, "-V"); altErr == nil {
			out = alt
		} else {
			return "", err
		}
	}

	return parseVersion(out), nil
}

// VerifyTool runs DetectVersion and treats an empty version string as
// success (the tool ran without error) rather than as a parse failure.
// Used by the resolver to confirm a candidate path is executable
// before adopting it.
func VerifyTool(ctx context.Context, toolPath string) (version string, err error) {
	v, vErr := DetectVersion(ctx, toolPath)
	if vErr != nil {
		return "", vErr
	}
	return v, nil
}

func runVersion(ctx context.Context, toolPath, flag string) (string, error) {
	cmd := exec.CommandContext(ctx, toolPath, flag)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return "", err
	}
	return string(out), nil
}

func parseVersion(output string) string {
	if output == "" {
		return ""
	}
	// Look at the first line first — that's where almost every tool
	// puts its version banner.
	first := strings.TrimSpace(strings.SplitN(output, "\n", 2)[0])
	if m := versionPattern.FindString(first); m != "" {
		return appendDistroSuffix(first, m)
	}
	if m := versionPattern.FindString(output); m != "" {
		return m
	}
	return ""
}

// appendDistroSuffix preserves a trailing distro / engine flavour
// label like "-MariaDB" or "(PostgreSQL)" so dashboards can
// distinguish forks at a glance.
func appendDistroSuffix(line, version string) string {
	idx := strings.Index(line, version)
	if idx < 0 {
		return version
	}
	tail := strings.TrimSpace(line[idx+len(version):])
	tail = strings.TrimLeft(tail, "-, ")
	if tail == "" {
		return version
	}
	// Keep the suffix short — full banners can be 100+ chars.
	if len(tail) > 32 {
		tail = tail[:32]
	}
	// Common flavour markers worth keeping inline.
	for _, kw := range []string{"MariaDB", "Percona", "Aurora", "PostgreSQL", "MongoDB", "AWS RDS"} {
		if strings.Contains(tail, kw) {
			return version + "-" + kw
		}
	}
	return version
}
