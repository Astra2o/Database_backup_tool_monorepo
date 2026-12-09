// Package logger provides a thread-safe structured logger with file rotation,
// level filtering, and dual output to stdout and a log file.
//
// Rotation strategy:
//
//   - The active file (e.g. `agent.log`) is renamed to
//     `agent.log.YYYYMMDD-HHMMSS` once it crosses MaxLogSize (50 MB) and
//     a fresh `agent.log` is opened.
//   - Rotated backups older than MaxLogBackupAge (7 days) are pruned —
//     once at logger Init and again every time we rotate. Without this
//     a busy host would accumulate gigabytes of `agent.log.*` files
//     forever, since the active file alone is the only thing the size
//     ceiling bounds.
//
// `ekbak logs` on systemd hosts streams from journalctl, whose
// retention is controlled by the OS (`journald.conf`) and is outside
// this package's scope.
package logger

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// Level defines log severity levels.
type Level int

const (
	LevelDebug Level = iota
	LevelInfo
	LevelWarn
	LevelError
)

// String returns the human-readable name for the log level.
func (l Level) String() string {
	switch l {
	case LevelDebug:
		return "DEBUG"
	case LevelInfo:
		return "INFO"
	case LevelWarn:
		return "WARN"
	case LevelError:
		return "ERROR"
	default:
		return "UNKNOWN"
	}
}

// ParseLevel converts a string to a Level. Defaults to LevelInfo.
func ParseLevel(s string) Level {
	switch s {
	case "debug", "DEBUG":
		return LevelDebug
	case "info", "INFO":
		return LevelInfo
	case "warn", "WARN", "warning", "WARNING":
		return LevelWarn
	case "error", "ERROR":
		return LevelError
	default:
		return LevelInfo
	}
}

// Logger is a thread-safe structured logger.
type Logger struct {
	mu             sync.Mutex
	file           *os.File
	level          Level
	toStdout       bool
	filePath       string
	maxSizeBytes   int64
	maxBackupAge   time.Duration
	lastBackupScan time.Time
}

const (
	// DefaultMaxLogSize is the rotation threshold for the active
	// log file. Crossing it triggers a rename to a timestamped
	// backup and a fresh active file.
	DefaultMaxLogSize = 50 * 1024 * 1024 // 50 MB

	// DefaultMaxLogBackupAge is how long rotated `agent.log.*`
	// backup files survive on disk. Anything older is deleted by
	// pruneOldBackups. Matches the on-host retention contract
	// (`ekbak logs` shows the most recent week of activity by
	// default — older operations are out of scope for in-process
	// debugging and Monitool already keeps the canonical record
	// of every backup job server-side).
	DefaultMaxLogBackupAge = 7 * 24 * time.Hour

	// backupScanInterval throttles pruneOldBackups. Without this
	// every rotation would re-scan the whole directory; on a host
	// rotating multiple times an hour the dirent walk would be
	// pure overhead. One scan a day is plenty since backups age
	// in days, not seconds.
	backupScanInterval = 24 * time.Hour
)

var (
	global     *Logger
	globalOnce sync.Once
)

// Options configures the logger at Init time.
//
// FilePath  — when non-empty, log lines are appended to this file
//
//	(with size-based rotation + 7-day backup retention).
//	Set to "" on systemd-managed hosts so we don't double-write
//	the same lines to disk when journald is already capturing
//	stdout — see cmd/agent/main.go for the wire-up.
//
// Level     — minimum severity to actually write.
type Options struct {
	FilePath string
	Level    Level
}

// Init initializes the global logger. Must be called once at startup.
//
// Always writes to stdout (so systemd-journal capture works); writes
// to a file only when opts.FilePath is non-empty.
func Init(opts Options) error {
	var initErr error
	globalOnce.Do(func() {
		l, err := newLogger(opts)
		if err != nil {
			initErr = err
			return
		}
		global = l
	})
	return initErr
}

func newLogger(opts Options) (*Logger, error) {
	l := &Logger{
		level:        opts.Level,
		toStdout:     true,
		filePath:     opts.FilePath,
		maxSizeBytes: DefaultMaxLogSize,
		maxBackupAge: DefaultMaxLogBackupAge,
	}

	// Stdout-only mode — chosen by callers running under systemd,
	// where journald captures stdout and a parallel agent.log file
	// would just duplicate every line. Skip the directory + file
	// open entirely so we don't accidentally leave behind an
	// empty agent.log next to the journal.
	if opts.FilePath == "" {
		return l, nil
	}

	// Ensure directory exists
	dir := filepath.Dir(opts.FilePath)
	if dir != "" && dir != "." {
		if err := os.MkdirAll(dir, 0755); err != nil {
			return nil, fmt.Errorf("failed to create log directory %s: %w", dir, err)
		}
	}

	file, err := os.OpenFile(opts.FilePath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0644)
	if err != nil {
		return nil, fmt.Errorf("failed to open log file %s: %w", opts.FilePath, err)
	}
	l.file = file

	// Sweep any stale backups left over from previous process
	// instances. Done once at Init so a host that rotated
	// frequently before being shut down for a month doesn't
	// keep those backups around indefinitely.
	l.pruneOldBackups()
	return l, nil
}

// Get returns the global logger instance. Falls back to stdout-only if not initialized.
func Get() *Logger {
	if global == nil {
		return &Logger{
			level:    LevelInfo,
			toStdout: true,
		}
	}
	return global
}

// Close flushes and closes the log file.
func (l *Logger) Close() {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.file != nil {
		_ = l.file.Sync()
		_ = l.file.Close()
		l.file = nil
	}
}

// log writes a formatted log line at the given level.
func (l *Logger) log(level Level, format string, args ...interface{}) {
	if level < l.level {
		return
	}

	l.mu.Lock()
	defer l.mu.Unlock()

	timestamp := time.Now().Format("2006-01-02 15:04:05.000")
	msg := fmt.Sprintf(format, args...)
	line := fmt.Sprintf("[%s] [%-5s] %s\n", timestamp, level.String(), msg)

	if l.toStdout {
		_, _ = fmt.Fprint(os.Stdout, line)
	}

	if l.file != nil {
		_, _ = io.WriteString(l.file, line)
		l.maybeRotate()
	}
}

// maybeRotate checks the file size and rotates if needed. Must be called under lock.
func (l *Logger) maybeRotate() {
	if l.file == nil {
		return
	}
	info, err := l.file.Stat()
	if err != nil || info.Size() < l.maxSizeBytes {
		return
	}

	// Close current file
	_ = l.file.Close()

	// Rename to timestamped backup
	backupName := fmt.Sprintf("%s.%s", l.filePath, time.Now().Format("20060102-150405"))
	_ = os.Rename(l.filePath, backupName)

	// Open fresh file
	l.file, _ = os.OpenFile(l.filePath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0644)

	// Sweep older rotated backups so the directory doesn't grow
	// without bound. Throttled to once a day — see backupScanInterval.
	l.pruneOldBackups()
}

// pruneOldBackups deletes rotated `<filePath>.<timestamp>` files
// whose mtime is older than maxBackupAge. Best-effort: any per-file
// error (permission, race with another process) is silently
// skipped so logging itself never blocks on filesystem hiccups.
//
// Caller must hold l.mu.
func (l *Logger) pruneOldBackups() {
	if l.filePath == "" || l.maxBackupAge <= 0 {
		return
	}
	if !l.lastBackupScan.IsZero() && time.Since(l.lastBackupScan) < backupScanInterval {
		return
	}
	l.lastBackupScan = time.Now()

	dir := filepath.Dir(l.filePath)
	if dir == "" {
		dir = "."
	}
	base := filepath.Base(l.filePath)
	prefix := base + "."

	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	cutoff := time.Now().Add(-l.maxBackupAge)
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		name := e.Name()
		// Match `agent.log.<timestamp>` shape only — leave the
		// active `agent.log` (and any unrelated files) alone.
		if !strings.HasPrefix(name, prefix) || name == base {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		if info.ModTime().After(cutoff) {
			continue
		}
		_ = os.Remove(filepath.Join(dir, name))
	}
}

// Debug logs at DEBUG level.
func Debug(format string, args ...interface{}) { Get().log(LevelDebug, format, args...) }

// Info logs at INFO level.
func Info(format string, args ...interface{}) { Get().log(LevelInfo, format, args...) }

// Warn logs at WARN level.
func Warn(format string, args ...interface{}) { Get().log(LevelWarn, format, args...) }

// Error logs at ERROR level.
func Error(format string, args ...interface{}) { Get().log(LevelError, format, args...) }
