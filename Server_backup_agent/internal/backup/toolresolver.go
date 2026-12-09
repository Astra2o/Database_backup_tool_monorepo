package backup

import (
	"context"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"

	"server-backup-agent/internal/config"
	agenterrors "server-backup-agent/internal/errors"
)

// Discovery via labels — used in API responses + persisted entries.
const (
	ViaMonitool = "monitool" // accepted via tool_paths_hint
	ViaSaved    = "saved"    // last-known-good entry from config
	ViaPath     = "path"     // exec.LookPath / system PATH
	ViaKnown    = "known"    // hardcoded platform location
	ViaGlob     = "glob"     // versioned wildcard pattern
	ViaWalk     = "walk"     // bounded WalkDir scan
	ViaManual   = "manual"   // operator-set via CLI
)

// Source labels for ToolPathEntry.Source — wider than the Via taxonomy
// because we want to remember WHO set the path even after a refresh.
const (
	SourceAuto     = "auto"     // resolver discovered it
	SourceManual   = "manual"   // operator typed it in
	SourceMonitool = "monitool" // pushed from Monitool via tool_paths_hint
)

// ResolveResult captures everything callers need to know about a
// successful tool resolution: the absolute path, the detected version,
// which tier produced it, and whether the location changed since the
// last persisted entry. Empty/zero on resolver failure.
type ResolveResult struct {
	// Path is the absolute path to the resolved binary, including
	// any platform-specific extension (e.g. .exe on Windows).
	Path string

	// Dir is filepath.Dir(Path) — useful for callers that want to
	// resolve sibling tools without re-running the full search.
	Dir string

	// Version is the parsed `--version` output. May be empty if the
	// tool ran successfully but produced no recognisable version
	// banner; treat as informational only.
	Version string

	// Via reports which tier produced the result (see the Via*
	// constants).
	Via string

	// Group is the resolver group key ("mysql" | "postgres" | "mongo").
	Group string

	// PreviousDir is the dir that was saved in config before this
	// resolve. Empty if no entry existed. When non-empty and != Dir,
	// the caller should surface a "tool path changed" warning.
	PreviousDir string

	// HintFailed is true when the request supplied a hint but it
	// did not pass `--version` verification — the resolver fell
	// through to lower tiers. HintError carries the underlying
	// failure reason.
	HintFailed bool
	HintError  string

	// SavedFailed is true when a previously-saved path no longer
	// works (binary deleted, install moved). The resolver clears
	// the bad entry and moves on. SavedError carries the reason.
	SavedFailed bool
	SavedError  string
}

// Persisted reports whether the result represents a fresh write to
// Config.ToolPaths (i.e. the dir changed). Used by the probe to
// decide whether to set ToolPathChanged on the API response.
func (r ResolveResult) Persisted() bool {
	return r.PreviousDir != "" && r.PreviousDir != r.Dir
}

// ResolveTool walks the layered priority chain to find an executable
// for `name` and returns the first hit. Side effect: persists the
// result back to cfg.ToolPaths so subsequent calls hit Tier 0a.
//
// Tier order (higher tier wins):
//
//	Tier 0   hint     — caller-supplied directory, verified via --version
//	Tier 0a  saved    — last-known-good from cfg.ToolPaths, re-verified
//	Tier 1   path     — exec.LookPath (system PATH)
//	Tier 2   known    — hardcoded platform install dirs
//	Tier 3   glob     — versioned wildcard patterns
//	Tier 4   walk     — bounded filepath.WalkDir on common parents
//
// On total miss, returns CodeBackupToolMissing with a distro-aware
// install hint embedded in Message.
func ResolveTool(ctx context.Context, name string, cfg *config.Config, hint string) (ResolveResult, error) {
	const op = "backup.ResolveTool"

	group := ToolGroup(name)
	res := ResolveResult{Group: group}

	if cfg != nil && group != "" {
		if prev, ok := cfg.LookupToolPath(group); ok {
			res.PreviousDir = prev.Dir
		}
	}

	// ── Tier 0 — request hint ─────────────────────────────────────────────
	// Operators (and Monitool itself) sometimes paste in a full
	// file path like "/usr/bin/mysql" or
	// "C:\xampp\mysql\bin\mysql.exe" instead of the install dir.
	// normalizeHintDir collapses those down to the parent dir so
	// tryDirVerify can find the binary next to it.
	if dir := normalizeHintDir(hint, name); dir != "" {
		if path, version, ok, hintErr := tryDirVerify(ctx, dir, name); ok {
			res.Path = path
			res.Dir = filepath.Dir(path)
			res.Version = version
			res.Via = ViaMonitool
			persist(cfg, group, res, SourceMonitool)
			return res, nil
		} else if hintErr != "" {
			res.HintFailed = true
			res.HintError = hintErr
		}
	}

	// ── Tier 0a — last-known-good from config ─────────────────────────────
	if cfg != nil && group != "" {
		if prev, ok := cfg.LookupToolPath(group); ok && prev.Dir != "" {
			if path, version, hit, savedErr := tryDirVerify(ctx, prev.Dir, name); hit {
				res.Path = path
				res.Dir = filepath.Dir(path)
				res.Version = version
				res.Via = ViaSaved
				// Persist refreshes LastVerifiedAt without rewriting
				// disk if nothing changed.
				persistKeepSource(cfg, group, res, prev.Source)
				return res, nil
			} else if savedErr != "" {
				res.SavedFailed = true
				res.SavedError = savedErr
				cfg.ForgetToolPath(group)
			}
		}
	}

	// ── Tier 1 — exec.LookPath ────────────────────────────────────────────
	if path, err := exec.LookPath(name); err == nil {
		if version, _ := DetectVersion(ctx, path); true {
			res.Path = path
			res.Dir = filepath.Dir(path)
			res.Version = version
			res.Via = ViaPath
			persist(cfg, group, res, SourceAuto)
			return res, nil
		}
	}

	// ── Tier 2 — known platform locations ─────────────────────────────────
	if group != "" {
		for _, dir := range knownLocations(group) {
			if path, version, ok, _ := tryDirVerify(ctx, dir, name); ok {
				res.Path = path
				res.Dir = filepath.Dir(path)
				res.Version = version
				res.Via = ViaKnown
				persist(cfg, group, res, SourceAuto)
				return res, nil
			}
		}
	}

	// ── Tier 3 — versioned glob patterns ──────────────────────────────────
	for _, pattern := range globPatterns(name) {
		matches, _ := filepath.Glob(pattern)
		if len(matches) == 0 {
			continue
		}
		// Highest version sorts last alphabetically for the version
		// strings embedded in dir names ("MySQL Server 8.0" vs "5.7"),
		// so prefer the tail.
		sort.Strings(matches)
		picked := matches[len(matches)-1]
		if version, err := DetectVersion(ctx, picked); err == nil {
			res.Path = picked
			res.Dir = filepath.Dir(picked)
			res.Version = version
			res.Via = ViaGlob
			persist(cfg, group, res, SourceAuto)
			return res, nil
		}
	}

	// ── Tier 4 — bounded WalkDir ─────────────────────────────────────────
	if group != "" {
		if path, version, ok := walkForBinary(ctx, group, name); ok {
			res.Path = path
			res.Dir = filepath.Dir(path)
			res.Version = version
			res.Via = ViaWalk
			persist(cfg, group, res, SourceAuto)
			return res, nil
		}
	}

	hint = InstallHint(group, DetectSystem())
	return res, agenterrors.New(
		agenterrors.CodeBackupToolMissing, op,
		fmt.Sprintf("required tool %q not found in PATH or any known location. %s", name, hint),
		nil,
	)
}

// normalizeHintDir trims whitespace off `hint` and — if it looks like
// a full path to a binary rather than the install directory —
// returns the parent dir instead. We do this so Monitool (or a
// hand-edited config) can send either form interchangeably:
//
//	tool_paths_hint["mysql"] = "/usr/bin"            // dir
//	tool_paths_hint["mysql"] = "/usr/bin/mysql"      // binary
//	tool_paths_hint["mysql"] = "/usr/bin/mysqldump"  // sibling binary
//	tool_paths_hint["mysql"] = "C:\\xampp\\mysql\\bin\\mysql.exe"
//
// Detection rules (first match wins, conservative on purpose so we
// never strip a legitimate dir name that happens to spell "mysql"):
//
//  1. If the hint exists on disk and Stat says it's a regular file,
//     return filepath.Dir(hint).
//  2. If the hint's basename (with any .exe/.cmd/.bat stripped on
//     Windows) maps to the same tool group as `name`, return
//     filepath.Dir(hint). This covers the typo'd / not-yet-installed
//     case where the file doesn't exist yet but the operator clearly
//     pointed at a binary.
//
// Otherwise the hint is returned unchanged.
func normalizeHintDir(hint, name string) string {
	hint = strings.TrimSpace(hint)
	if hint == "" {
		return ""
	}

	if info, err := os.Stat(hint); err == nil && !info.IsDir() {
		return filepath.Dir(hint)
	}

	base := filepath.Base(hint)
	trimmed := strings.ToLower(base)
	for _, ext := range []string{".exe", ".cmd", ".bat"} {
		if strings.HasSuffix(trimmed, ext) {
			trimmed = strings.TrimSuffix(trimmed, ext)
			break
		}
	}
	wantGroup := ToolGroup(name)
	if wantGroup != "" && ToolGroup(trimmed) == wantGroup {
		return filepath.Dir(hint)
	}
	return hint
}

// tryDirVerify joins dir + ExeName(name), checks the file exists, and
// verifies it's executable by running `--version`. Returns the
// absolute path on success.
func tryDirVerify(ctx context.Context, dir, name string) (path, version string, ok bool, errMsg string) {
	candidate := filepath.Join(dir, ExeName(name))
	info, err := os.Stat(candidate)
	if err != nil {
		return "", "", false, fmt.Sprintf("%s: %v", candidate, err)
	}
	if info.IsDir() {
		return "", "", false, fmt.Sprintf("%s is a directory, expected a file", candidate)
	}
	v, vErr := DetectVersion(ctx, candidate)
	if vErr != nil {
		return "", "", false, fmt.Sprintf("%s: --version failed (%v)", candidate, vErr)
	}
	return candidate, v, true, ""
}

// walkForBinary runs a bounded filepath.WalkDir over walkRoots(group)
// looking for a file named ExeName(name). Each root is searched up to
// 6 levels deep so a /usr/local-style tree (mysql/8.0/bin/mysqldump)
// is reachable but the agent doesn't burn 30+ seconds on a
// pathological filesystem.
func walkForBinary(ctx context.Context, group, name string) (string, string, bool) {
	const maxDepth = 6
	target := ExeName(name)
	for _, root := range walkRoots(group) {
		if info, err := os.Stat(root); err != nil || !info.IsDir() {
			continue
		}
		var found string
		_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				return fs.SkipDir
			}
			if depthBetween(root, p) > maxDepth {
				return fs.SkipDir
			}
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if !d.IsDir() && strings.EqualFold(d.Name(), target) {
				found = p
				return filepath.SkipAll
			}
			return nil
		})
		if found == "" {
			continue
		}
		v, vErr := DetectVersion(ctx, found)
		if vErr != nil {
			continue
		}
		return found, v, true
	}
	return "", "", false
}

func depthBetween(root, p string) int {
	rel, err := filepath.Rel(root, p)
	if err != nil {
		return 999
	}
	if rel == "." {
		return 0
	}
	return strings.Count(rel, string(os.PathSeparator)) + 1
}

func persist(cfg *config.Config, group string, r ResolveResult, source string) {
	if cfg == nil || group == "" {
		return
	}
	cfg.RememberToolPath(group, r.Dir, r.Version, r.Via, source)
}

func persistKeepSource(cfg *config.Config, group string, r ResolveResult, prevSource string) {
	if prevSource == "" {
		prevSource = SourceAuto
	}
	persist(cfg, group, r, prevSource)
}
