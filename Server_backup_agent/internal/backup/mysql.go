package backup

import (
	"compress/gzip"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"server-backup-agent/internal/api"
	"server-backup-agent/internal/config"
	agenterrors "server-backup-agent/internal/errors"
	"server-backup-agent/internal/logger"
)

// DumpMySQL executes mysqldump for all relevant databases in the engine config.
func DumpMySQL(ctx context.Context, eng api.EngineConfig, dumpDir string, manifest *api.BackupManifest, cfg *config.Config) {
	const op = "backup.DumpMySQL"

	dbs := eng.IncludeDatabases

	// If no include list, discover databases dynamically
	if len(dbs) == 0 {
		discovered, err := listMySQLDatabases(ctx, eng, cfg)
		if err != nil {
			logger.Error("[%s] Failed to list MySQL databases: %v", op, err)
			manifest.Failed = append(manifest.Failed, api.ManifestFailed{
				DB: "ALL", Engine: "mysql",
				Error: fmt.Sprintf("failed to list databases: %v", err),
			})
			return
		}
		dbs = filterDatabases(discovered, eng.ExcludeDatabases,
			[]string{"information_schema", "performance_schema", "mysql", "sys"})
	}

	// Per-engine subdir keeps the zip readable: backup.zip/mysql/<db>.sql.gz
	// instead of a flat soup with engine-prefixed filenames. Created
	// lazily so a discovery-only failure above doesn't leave empty
	// dirs behind in the scratch tree.
	engineDir := filepath.Join(dumpDir, "mysql")
	if err := os.MkdirAll(engineDir, 0755); err != nil {
		logger.Error("[%s] Failed to create mysql dump dir: %v", op, err)
		manifest.Failed = append(manifest.Failed, api.ManifestFailed{
			DB: "ALL", Engine: "mysql",
			Error: fmt.Sprintf("failed to create dump dir: %v", err),
		})
		return
	}

	for _, db := range dbs {
		db = strings.TrimSpace(db)
		if db == "" {
			continue
		}

		logger.Info("Dumping MySQL database: %s", db)
		// .sql.gz: mysqldump stdout is streamed straight through a
		// gzip.Writer into this file, so the raw SQL never lands on
		// disk. Restore side must gunzip before feeding to mysql.
		outputFile := filepath.Join(engineDir, db+".sql.gz")

		err := runMySQLDump(ctx, eng, db, outputFile, cfg)
		if err != nil {
			logger.Error("[%s] Failed to dump MySQL database %s: %v", op, db, err)
			manifest.Failed = append(manifest.Failed, api.ManifestFailed{
				DB: db, Engine: "mysql", Error: err.Error(),
			})
			continue
		}

		size := fileSize(outputFile)
		tables := countMySQLTables(ctx, eng, db, cfg)

		manifest.Databases = append(manifest.Databases, api.ManifestDatabase{
			DB: db, Engine: "mysql", Size: size, Tables: tables,
		})
		logger.Info("  ✓ MySQL %s dumped (%d bytes, %d tables)", db, size, tables)
	}
}

func listMySQLDatabases(ctx context.Context, eng api.EngineConfig, cfg *config.Config) ([]string, error) {
	args := append(mysqlConnArgs(eng),
		"-N", "-B", "-e", "SHOW DATABASES",
	)
	out, err := runResolvedCommand(ctx, "mysql", cfg, "", args, nil)
	if err != nil {
		return nil, err
	}

	var dbs []string
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimSpace(line)
		if line != "" {
			dbs = append(dbs, line)
		}
	}
	return dbs, nil
}

// runMySQLDump streams mysqldump's stdout through a gzip.Writer into
// outputFile (expected to end in .sql.gz). The raw SQL never sits on
// disk in plaintext form — savings on disk IO, peak space usage, and
// (mildly) leaking sensitive row data to the filesystem.
//
// We deliberately omit --result-file (which forces mysqldump to write
// the file itself) so we own the byte stream end-to-end.
func runMySQLDump(ctx context.Context, eng api.EngineConfig, db, outputFile string, cfg *config.Config) error {
	const op = "backup.runMySQLDump"

	args := append(mysqlConnArgs(eng),
		"--single-transaction",
		"--routines",
		"--triggers",
		"--events",
		db,
	)

	f, err := os.Create(outputFile)
	if err != nil {
		return agenterrors.New(agenterrors.CodeBackupDump, op,
			fmt.Sprintf("failed to create dump file for '%s'", db), err)
	}
	gz := gzip.NewWriter(f)

	dumpErr := runResolvedCommandStream(ctx, "mysqldump", cfg, "", args, nil, gz)

	// Close in reverse order. gzip's Close flushes the trailer —
	// without it the resulting file is silently truncated and gunzip
	// reports "unexpected EOF". We surface the first error we see.
	if closeErr := gz.Close(); closeErr != nil && dumpErr == nil {
		dumpErr = closeErr
	}
	if closeErr := f.Close(); closeErr != nil && dumpErr == nil {
		dumpErr = closeErr
	}

	if dumpErr != nil {
		// Partial / corrupt file is worse than no file: the executor
		// would otherwise stat() it and report a misleading size.
		_ = os.Remove(outputFile)
		return agenterrors.New(agenterrors.CodeBackupDump, op,
			fmt.Sprintf("mysqldump failed for database '%s'", db), dumpErr)
	}
	return nil
}

func countMySQLTables(ctx context.Context, eng api.EngineConfig, db string, cfg *config.Config) int {
	args := append(mysqlConnArgs(eng),
		"-N", "-B", "-e",
		fmt.Sprintf("SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = '%s'", db),
	)
	out, err := runResolvedCommand(ctx, "mysql", cfg, "", args, nil)
	if err != nil {
		return 0
	}
	var count int
	fmt.Sscanf(strings.TrimSpace(out), "%d", &count)
	return count
}

// mysqlConnArgs builds the host/port/user/password CLI prefix shared
// by mysql + mysqldump invocations.
//
// The password flag is emitted ONLY when a password is configured.
// Passing a bare `-p` (i.e. fmt.Sprintf("-p%s", "") which renders as
// the literal string "-p") tells mysql/mysqldump to read the password
// from stdin/TTY — that would hang the agent forever since we run
// without a controlling terminal. Skipping the flag entirely lets the
// tool authenticate as a passwordless user, which is what we want.
func mysqlConnArgs(eng api.EngineConfig) []string {
	args := []string{
		fmt.Sprintf("-h%s", eng.Host),
		fmt.Sprintf("-P%d", eng.Port),
		fmt.Sprintf("-u%s", eng.Username),
	}
	if eng.Password != "" {
		args = append(args, fmt.Sprintf("-p%s", eng.Password))
	}
	return args
}

// ── Shared helpers ───────────────────────────────────────────────────────────

// filterDatabases removes system and explicitly excluded databases from the list.
func filterDatabases(all []string, exclude []string, systemDBs []string) []string {
	excludeMap := make(map[string]bool)
	for _, e := range exclude {
		excludeMap[strings.ToLower(e)] = true
	}
	for _, s := range systemDBs {
		excludeMap[strings.ToLower(s)] = true
	}

	var result []string
	for _, db := range all {
		if !excludeMap[strings.ToLower(db)] {
			result = append(result, db)
		}
	}
	return result
}

// fileSize returns the size in bytes of a file, or 0 on error.
func fileSize(path string) int64 {
	fi, err := os.Stat(path)
	if err != nil {
		return 0
	}
	return fi.Size()
}
