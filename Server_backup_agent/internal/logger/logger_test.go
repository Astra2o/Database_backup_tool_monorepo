package logger

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// touchBackup creates an `agent.log.<timestamp>` style file in dir
// with a specific mtime so we can exercise the age threshold.
func touchBackup(t *testing.T, dir, base, suffix string, age time.Duration) string {
	t.Helper()
	path := filepath.Join(dir, fmt.Sprintf("%s.%s", base, suffix))
	if err := os.WriteFile(path, []byte("dummy"), 0640); err != nil {
		t.Fatalf("write backup: %v", err)
	}
	mt := time.Now().Add(-age)
	if err := os.Chtimes(path, mt, mt); err != nil {
		t.Fatalf("chtimes: %v", err)
	}
	return path
}

func TestPruneOldBackupsRemovesOnlyOldFiles(t *testing.T) {
	dir := t.TempDir()
	active := filepath.Join(dir, "agent.log")
	if err := os.WriteFile(active, []byte("active"), 0640); err != nil {
		t.Fatalf("write active log: %v", err)
	}

	old := touchBackup(t, dir, "agent.log", "20260101-000000", 30*24*time.Hour)
	recent := touchBackup(t, dir, "agent.log", "20260612-100000", 1*time.Hour)
	// File NOT matching the prefix — must be left alone.
	unrelated := filepath.Join(dir, "other.txt")
	if err := os.WriteFile(unrelated, []byte("untouched"), 0640); err != nil {
		t.Fatalf("write unrelated: %v", err)
	}
	mt := time.Now().Add(-30 * 24 * time.Hour)
	_ = os.Chtimes(unrelated, mt, mt)

	l := &Logger{
		filePath:     active,
		maxBackupAge: DefaultMaxLogBackupAge,
	}
	l.pruneOldBackups()

	if _, err := os.Stat(old); !os.IsNotExist(err) {
		t.Errorf("old backup %s should have been pruned (err=%v)", old, err)
	}
	if _, err := os.Stat(recent); err != nil {
		t.Errorf("recent backup %s must survive pruning: %v", recent, err)
	}
	if _, err := os.Stat(active); err != nil {
		t.Errorf("active log file %s must NEVER be pruned: %v", active, err)
	}
	if _, err := os.Stat(unrelated); err != nil {
		t.Errorf("non-matching file %s must NEVER be pruned: %v", unrelated, err)
	}
}

func TestPruneOldBackupsRespectsScanInterval(t *testing.T) {
	dir := t.TempDir()
	active := filepath.Join(dir, "agent.log")
	if err := os.WriteFile(active, nil, 0640); err != nil {
		t.Fatal(err)
	}

	l := &Logger{
		filePath:       active,
		maxBackupAge:   DefaultMaxLogBackupAge,
		lastBackupScan: time.Now(), // pretend we just scanned
	}

	old := touchBackup(t, dir, "agent.log", "20260101-000000", 30*24*time.Hour)
	l.pruneOldBackups()
	if _, err := os.Stat(old); err != nil {
		t.Errorf("scan within interval must NOT prune; got err=%v", err)
	}

	// Force a rescan by zeroing the throttle timestamp.
	l.lastBackupScan = time.Time{}
	l.pruneOldBackups()
	if _, err := os.Stat(old); !os.IsNotExist(err) {
		t.Errorf("after scan-interval reset, old backup should be pruned (err=%v)", err)
	}
}

func TestPruneOldBackupsZeroAgeIsNoOp(t *testing.T) {
	dir := t.TempDir()
	active := filepath.Join(dir, "agent.log")
	if err := os.WriteFile(active, nil, 0640); err != nil {
		t.Fatal(err)
	}
	old := touchBackup(t, dir, "agent.log", "20260101-000000", 30*24*time.Hour)

	l := &Logger{filePath: active, maxBackupAge: 0}
	l.pruneOldBackups()

	if _, err := os.Stat(old); err != nil {
		t.Errorf("zero retention must disable pruning, got err=%v", err)
	}
}

func TestNewLoggerStdoutOnlyDoesNotCreateFile(t *testing.T) {
	// Empty FilePath = stdout-only mode (used under systemd, where
	// journald already captures stdout). Logger MUST NOT touch
	// the disk in this mode — no rogue agent.log next to the
	// journal, no MkdirAll on a non-existent path.
	l, err := newLogger(Options{Level: LevelInfo})
	if err != nil {
		t.Fatalf("newLogger stdout-only: %v", err)
	}
	if l.file != nil {
		t.Errorf("stdout-only logger must not open a file")
	}
	if !l.toStdout {
		t.Errorf("stdout-only logger must keep toStdout=true")
	}

	// Driving the logger should not panic and should not crash on
	// the nil file. We don't assert the line went anywhere — that
	// would require capturing real stdout — just that the call
	// is safe.
	l.log(LevelInfo, "hello")
	l.log(LevelError, "world")
}

func TestNewLoggerWithFilePathOpensAndPrunes(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "agent.log")

	// Pre-existing stale backup that newLogger() must sweep on Init.
	stale := touchBackup(t, dir, "agent.log", "20251201-000000", 30*24*time.Hour)

	l, err := newLogger(Options{FilePath: logPath, Level: LevelInfo})
	if err != nil {
		t.Fatalf("newLogger: %v", err)
	}
	defer l.Close()

	if l.file == nil {
		t.Fatalf("file-mode logger must open the file")
	}
	if _, err := os.Stat(logPath); err != nil {
		t.Errorf("active log file should exist: %v", err)
	}
	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Errorf("stale backup should have been pruned at Init: %v", err)
	}
}
