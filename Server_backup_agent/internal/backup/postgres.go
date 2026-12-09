package backup

import (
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

// DumpPostgres executes pg_dump for all relevant databases in the engine config.
func DumpPostgres(ctx context.Context, eng api.EngineConfig, dumpDir string, manifest *api.BackupManifest, cfg *config.Config) {
	const op = "backup.DumpPostgres"

	env := []string{fmt.Sprintf("PGPASSWORD=%s", eng.Password)}
	dbs := eng.IncludeDatabases

	if len(dbs) == 0 {
		discovered, err := listPostgresDatabases(ctx, eng, env, cfg)
		if err != nil {
			logger.Error("[%s] Failed to list PostgreSQL databases: %v", op, err)
			manifest.Failed = append(manifest.Failed, api.ManifestFailed{
				DB: "ALL", Engine: "postgres",
				Error: fmt.Sprintf("failed to list databases: %v", err),
			})
			return
		}
		dbs = filterDatabases(discovered, eng.ExcludeDatabases, nil)
	}

	// Per-engine subdir: backup.zip/postgres/<db>.dump
	engineDir := filepath.Join(dumpDir, "postgres")
	if err := os.MkdirAll(engineDir, 0755); err != nil {
		logger.Error("[%s] Failed to create postgres dump dir: %v", op, err)
		manifest.Failed = append(manifest.Failed, api.ManifestFailed{
			DB: "ALL", Engine: "postgres",
			Error: fmt.Sprintf("failed to create dump dir: %v", err),
		})
		return
	}

	for _, db := range dbs {
		db = strings.TrimSpace(db)
		if db == "" {
			continue
		}

		logger.Info("Dumping PostgreSQL database: %s", db)
		outputFile := filepath.Join(engineDir, db+".dump")

		err := runPgDump(ctx, eng, db, outputFile, env, cfg)
		if err != nil {
			logger.Error("[%s] Failed to dump PostgreSQL database %s: %v", op, db, err)
			manifest.Failed = append(manifest.Failed, api.ManifestFailed{
				DB: db, Engine: "postgres", Error: err.Error(),
			})
			continue
		}

		size := fileSize(outputFile)
		tables := countPostgresTables(ctx, eng, db, env, cfg)

		manifest.Databases = append(manifest.Databases, api.ManifestDatabase{
			DB: db, Engine: "postgres", Size: size, Tables: tables,
		})
		logger.Info("  ✓ PostgreSQL %s dumped (%d bytes, %d tables)", db, size, tables)
	}
}

func listPostgresDatabases(ctx context.Context, eng api.EngineConfig, env []string, cfg *config.Config) ([]string, error) {
	args := []string{
		"-h", eng.Host,
		"-p", fmt.Sprintf("%d", eng.Port),
		"-U", eng.Username,
		"-d", "postgres",
		"-t", "-A", "-c",
		"SELECT datname FROM pg_database WHERE datistemplate = false",
	}
	out, err := runResolvedCommand(ctx, "psql", cfg, "", args, env)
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

func runPgDump(ctx context.Context, eng api.EngineConfig, db, outputFile string, env []string, cfg *config.Config) error {
	args := []string{
		"-h", eng.Host,
		"-p", fmt.Sprintf("%d", eng.Port),
		"-U", eng.Username,
		"-F", "c", // Custom format (compressed)
		"-b",      // Include large objects
		"-v",      // Verbose
		"-f", outputFile,
		db,
	}
	_, err := runResolvedCommand(ctx, "pg_dump", cfg, "", args, env)
	if err != nil {
		return agenterrors.New(agenterrors.CodeBackupDump, "backup.runPgDump",
			fmt.Sprintf("pg_dump failed for database '%s'", db), err)
	}
	return nil
}

func countPostgresTables(ctx context.Context, eng api.EngineConfig, db string, env []string, cfg *config.Config) int {
	args := []string{
		"-h", eng.Host,
		"-p", fmt.Sprintf("%d", eng.Port),
		"-U", eng.Username,
		"-d", db,
		"-t", "-A", "-c",
		"SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = 'public'",
	}
	out, err := runResolvedCommand(ctx, "psql", cfg, "", args, env)
	if err != nil {
		return 0
	}
	var count int
	fmt.Sscanf(strings.TrimSpace(out), "%d", &count)
	return count
}
