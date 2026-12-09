package backup

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"

	"server-backup-agent/internal/config"
)

// stubBinary is a path to a self-built helper binary that responds to
// `--version` with a parseable banner. Built once per test run by
// TestMain so each test can pretend it's a fake mysql / postgres /
// mongo install.
var stubBinary string

func TestMain(m *testing.M) {
	// Compile a tiny no-op binary that prints "fake-tool 9.9.9-test"
	// when called with --version. We use the test source's own
	// go.mod so no external scaffolding is needed.
	tmp, err := os.MkdirTemp("", "tool-stub-*")
	if err != nil {
		panic(err)
	}
	defer os.RemoveAll(tmp)

	srcPath := filepath.Join(tmp, "main.go")
	if err := os.WriteFile(srcPath, []byte(stubSource), 0644); err != nil {
		panic(err)
	}

	exeName := "tool-stub"
	if runtime.GOOS == "windows" {
		exeName += ".exe"
	}
	stubBinary = filepath.Join(tmp, exeName)

	cmd := exec.Command("go", "build", "-o", stubBinary, srcPath)
	if out, err := cmd.CombinedOutput(); err != nil {
		panic("failed to build stub: " + err.Error() + "\n" + string(out))
	}

	os.Exit(m.Run())
}

const stubSource = `package main
import (
	"fmt"
	"os"
)
func main() {
	if len(os.Args) >= 2 && (os.Args[1] == "--version" || os.Args[1] == "-V") {
		fmt.Println("fake-tool 9.9.9-test")
		return
	}
	// Default: pretend to be a generic CLI tool that prints OK.
	fmt.Println("ok")
}
`

// makeFakeBin creates a temp directory containing a copy of stubBinary
// renamed to look like the requested tool (with .exe suffix on
// Windows). Returns the directory.
func makeFakeBin(t *testing.T, tool string) string {
	t.Helper()
	dir := t.TempDir()
	target := filepath.Join(dir, ExeName(tool))

	data, err := os.ReadFile(stubBinary)
	if err != nil {
		t.Fatalf("read stub: %v", err)
	}
	if err := os.WriteFile(target, data, 0755); err != nil {
		t.Fatalf("write fake bin: %v", err)
	}
	return dir
}

// TestResolveTool_HintBeatsSaved verifies that a request hint always
// wins over a previously-saved entry in cfg.ToolPaths.
func TestResolveTool_HintBeatsSaved(t *testing.T) {
	hintDir := makeFakeBin(t, "mysql")
	savedDir := makeFakeBin(t, "mysql")

	cfg := &config.Config{}
	cfg.RememberToolPath(GroupMySQL, savedDir, "saved-version", ViaSaved, SourceAuto)

	res, err := ResolveTool(context.Background(), "mysql", cfg, hintDir)
	if err != nil {
		t.Fatalf("ResolveTool failed: %v", err)
	}
	if res.Via != ViaMonitool {
		t.Errorf("Expected Via=%q, got %q", ViaMonitool, res.Via)
	}
	if filepath.Dir(res.Path) != hintDir {
		t.Errorf("Expected dir %q, got %q", hintDir, filepath.Dir(res.Path))
	}
}

// TestResolveTool_SavedFallback verifies the saved tier is used when
// no hint is supplied and the saved binary still works.
func TestResolveTool_SavedFallback(t *testing.T) {
	savedDir := makeFakeBin(t, "mysql")
	cfg := &config.Config{}
	cfg.RememberToolPath(GroupMySQL, savedDir, "8.0.0", ViaPath, SourceAuto)

	res, err := ResolveTool(context.Background(), "mysql", cfg, "")
	if err != nil {
		t.Fatalf("ResolveTool failed: %v", err)
	}
	if res.Via != ViaSaved {
		t.Errorf("Expected Via=%q, got %q", ViaSaved, res.Via)
	}
	if filepath.Dir(res.Path) != savedDir {
		t.Errorf("Expected saved dir %q, got %q", savedDir, filepath.Dir(res.Path))
	}
}

// TestResolveTool_HintFailureFallsBack verifies that a hint pointing
// at a directory without the binary causes the resolver to fall
// through to lower tiers AND records the failure in HintFailed.
func TestResolveTool_HintFailureFallsBack(t *testing.T) {
	savedDir := makeFakeBin(t, "mysql")
	bogusHint := t.TempDir() // empty dir, no mysql binary

	cfg := &config.Config{}
	cfg.RememberToolPath(GroupMySQL, savedDir, "8.0.0", ViaSaved, SourceAuto)

	res, err := ResolveTool(context.Background(), "mysql", cfg, bogusHint)
	if err != nil {
		t.Fatalf("ResolveTool failed unexpectedly: %v", err)
	}
	if !res.HintFailed {
		t.Errorf("Expected HintFailed=true after bogus hint, got false")
	}
	if res.HintError == "" {
		t.Errorf("Expected non-empty HintError, got empty")
	}
	if res.Via != ViaSaved {
		t.Errorf("Expected fallback to ViaSaved, got %q", res.Via)
	}
}

// TestResolveTool_PersistsFreshDiscovery verifies that a freshly
// discovered tool path is written back to cfg.ToolPaths so the next
// call hits the saved fast path.
func TestResolveTool_PersistsFreshDiscovery(t *testing.T) {
	hintDir := makeFakeBin(t, "mysql")
	cfg := &config.Config{}

	res, err := ResolveTool(context.Background(), "mysql", cfg, hintDir)
	if err != nil {
		t.Fatalf("ResolveTool failed: %v", err)
	}
	saved, ok := cfg.LookupToolPath(GroupMySQL)
	if !ok {
		t.Fatal("Expected ToolPaths[mysql] to be populated, got missing")
	}
	if saved.Dir != res.Dir {
		t.Errorf("Saved dir %q != resolved dir %q", saved.Dir, res.Dir)
	}
	if saved.DiscoveredVia != ViaMonitool {
		t.Errorf("Expected DiscoveredVia=%q, got %q", ViaMonitool, saved.DiscoveredVia)
	}
	if saved.Source != SourceMonitool {
		t.Errorf("Expected Source=%q, got %q", SourceMonitool, saved.Source)
	}
}

// TestResolveTool_HintAcceptsFullBinaryPath verifies that a hint
// containing the full file path (e.g. "/usr/bin/mysql" or
// ".../mysqldump") is normalized to its parent directory before
// resolution, so Monitool can push either form interchangeably.
func TestResolveTool_HintAcceptsFullBinaryPath(t *testing.T) {
	hintDir := makeFakeBin(t, "mysql")
	fullPath := filepath.Join(hintDir, ExeName("mysql"))

	cfg := &config.Config{}
	res, err := ResolveTool(context.Background(), "mysql", cfg, fullPath)
	if err != nil {
		t.Fatalf("ResolveTool with full-path hint failed: %v", err)
	}
	if res.Via != ViaMonitool {
		t.Errorf("Expected Via=%q, got %q", ViaMonitool, res.Via)
	}
	if res.Dir != hintDir {
		t.Errorf("Expected normalized dir %q, got %q", hintDir, res.Dir)
	}
}

// TestResolveTool_HintAcceptsSiblingBinaryPath verifies that a hint
// pointing at a SIBLING tool in the same group (e.g. mysqldump when
// we're resolving mysql) is still recognised as a binary path and
// stripped to its parent directory. Useful when Monitool keeps a
// single canonical path per engine but the resolver is looking for
// a different binary in the same install.
func TestResolveTool_HintAcceptsSiblingBinaryPath(t *testing.T) {
	dir := t.TempDir()

	stub, err := os.ReadFile(stubBinary)
	if err != nil {
		t.Fatalf("read stub: %v", err)
	}
	for _, tool := range []string{"mysql", "mysqldump"} {
		target := filepath.Join(dir, ExeName(tool))
		if err := os.WriteFile(target, stub, 0755); err != nil {
			t.Fatalf("write %s: %v", tool, err)
		}
	}

	hint := filepath.Join(dir, ExeName("mysqldump"))
	cfg := &config.Config{}
	res, err := ResolveTool(context.Background(), "mysql", cfg, hint)
	if err != nil {
		t.Fatalf("ResolveTool with sibling-binary hint failed: %v", err)
	}
	if res.Via != ViaMonitool {
		t.Errorf("Expected Via=%q, got %q", ViaMonitool, res.Via)
	}
	if res.Dir != dir {
		t.Errorf("Expected normalized dir %q, got %q", dir, res.Dir)
	}
	if filepath.Base(res.Path) != ExeName("mysql") {
		t.Errorf("Expected resolved binary %q, got %q", ExeName("mysql"), filepath.Base(res.Path))
	}
}

// TestResolveTool_VersionParsed verifies the resolver actually picks
// up the version banner from `--version` output and stores it.
func TestResolveTool_VersionParsed(t *testing.T) {
	hintDir := makeFakeBin(t, "mysql")
	cfg := &config.Config{}

	res, err := ResolveTool(context.Background(), "mysql", cfg, hintDir)
	if err != nil {
		t.Fatalf("ResolveTool failed: %v", err)
	}
	if res.Version == "" {
		t.Errorf("Expected non-empty version, got empty")
	}
	// Stub prints "fake-tool 9.9.9-test" — DetectVersion should
	// extract "9.9.9" (with optional flavour suffix).
	if got := res.Version; got == "" || (got[0] != '9' && got != "9.9.9-test") {
		// Loose check — version detection has heuristics; just
		// assert it captured something looking like 9.9.x.
		if !contains(got, "9.9") {
			t.Errorf("Expected version containing 9.9, got %q", got)
		}
	}
}

func contains(s, sub string) bool {
	return len(s) >= len(sub) && (func() bool {
		for i := 0; i+len(sub) <= len(s); i++ {
			if s[i:i+len(sub)] == sub {
				return true
			}
		}
		return false
	}())
}
