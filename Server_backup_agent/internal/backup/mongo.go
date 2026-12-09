package backup

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"server-backup-agent/internal/api"
	"server-backup-agent/internal/config"
	agenterrors "server-backup-agent/internal/errors"
	"server-backup-agent/internal/logger"
)

// DumpMongo executes mongodump for all relevant databases in the engine config.
func DumpMongo(ctx context.Context, eng api.EngineConfig, dumpDir string, manifest *api.BackupManifest, cfg *config.Config) {
	const op = "backup.DumpMongo"

	authSource := parseAuthSource(eng.AuthOptions)

	baseArgs := buildMongoBaseArgs(eng, authSource)
	dbs := eng.IncludeDatabases

	if len(dbs) == 0 {
		discovered, err := listMongoDatabases(ctx, eng, baseArgs, dumpDir, cfg)
		if err != nil {
			logger.Error("[%s] Failed to list MongoDB databases: %v", op, err)
			manifest.Failed = append(manifest.Failed, api.ManifestFailed{
				DB: "ALL", Engine: "mongo",
				Error: fmt.Sprintf("failed to list databases: %v", err),
			})
			return
		}
		dbs = filterDatabases(discovered, eng.ExcludeDatabases,
			[]string{"admin", "config", "local"})
	}

	// Per-engine subdir: backup.zip/mongo/<db>.archive. Created AFTER
	// listMongoDatabases because that helper drops a `_mongo_discovery`
	// scratch tree directly under dumpDir, and we don't want to mingle
	// it with the real per-db archives.
	engineDir := filepath.Join(dumpDir, "mongo")
	if err := os.MkdirAll(engineDir, 0755); err != nil {
		logger.Error("[%s] Failed to create mongo dump dir: %v", op, err)
		manifest.Failed = append(manifest.Failed, api.ManifestFailed{
			DB: "ALL", Engine: "mongo",
			Error: fmt.Sprintf("failed to create dump dir: %v", err),
		})
		return
	}

	for _, db := range dbs {
		db = strings.TrimSpace(db)
		if db == "" {
			continue
		}

		logger.Info("Dumping MongoDB database: %s", db)
		outputFile := filepath.Join(engineDir, db+".archive")

		err := runMongoDump(ctx, baseArgs, db, outputFile, cfg)
		if err != nil {
			logger.Error("[%s] Failed to dump MongoDB database %s: %v", op, db, err)
			manifest.Failed = append(manifest.Failed, api.ManifestFailed{
				DB: db, Engine: "mongo", Error: err.Error(),
			})
			continue
		}

		size := fileSize(outputFile)
		collections := countMongoCollections(ctx, eng, baseArgs, db, cfg)

		manifest.Databases = append(manifest.Databases, api.ManifestDatabase{
			DB: db, Engine: "mongo", Size: size, Tables: collections,
		})
		logger.Info("  ✓ MongoDB %s dumped (%d bytes, %d collections)", db, size, collections)
	}
}

func parseAuthSource(authOpts *string) string {
	if authOpts == nil || *authOpts == "" {
		return ""
	}
	var opts map[string]interface{}
	if err := json.Unmarshal([]byte(*authOpts), &opts); err != nil {
		return ""
	}
	if src, ok := opts["authSource"].(string); ok {
		return src
	}
	return ""
}

func buildMongoBaseArgs(eng api.EngineConfig, authSource string) []string {
	args := []string{
		"--host", eng.Host,
		"--port", fmt.Sprintf("%d", eng.Port),
	}
	// Mongo without `--auth` (and many local dev setups) accepts
	// unauthenticated connections. Emitting `-u "" -p ""` would force
	// SCRAM auth with empty credentials and fail. Skip the flags
	// entirely when no password is configured.
	if eng.Password != "" {
		args = append(args, "-u", eng.Username, "-p", eng.Password)
		if authSource != "" {
			args = append(args, "--authenticationDatabase", authSource)
		}
	}
	return args
}

func listMongoDatabases(ctx context.Context, eng api.EngineConfig, baseArgs []string, dumpDir string, cfg *config.Config) ([]string, error) {
	// Run a full mongodump to a temp directory to discover database names
	tempOut := filepath.Join(dumpDir, "_mongo_discovery")
	_ = os.RemoveAll(tempOut)
	defer os.RemoveAll(tempOut)

	args := append(append([]string{}, baseArgs...), "--out", tempOut)
	_, err := runResolvedCommand(ctx, "mongodump", cfg, "", args, nil)
	if err != nil {
		return nil, err
	}

	entries, err := os.ReadDir(tempOut)
	if err != nil {
		return nil, err
	}

	var dbs []string
	for _, entry := range entries {
		if entry.IsDir() {
			dbs = append(dbs, entry.Name())
		}
	}
	return dbs, nil
}

func runMongoDump(ctx context.Context, baseArgs []string, db, outputFile string, cfg *config.Config) error {
	args := append(append([]string{}, baseArgs...), "--db", db, "--archive="+outputFile, "--gzip")
	_, err := runResolvedCommand(ctx, "mongodump", cfg, "", args, nil)
	if err != nil {
		return agenterrors.New(agenterrors.CodeBackupDump, "backup.runMongoDump",
			fmt.Sprintf("mongodump failed for database '%s'", db), err)
	}
	return nil
}

func countMongoCollections(ctx context.Context, eng api.EngineConfig, baseArgs []string, db string, cfg *config.Config) int {
	evalArgs := append(append([]string{}, baseArgs...),
		"--quiet", "--eval", fmt.Sprintf("db.getSiblingDB('%s').getCollectionNames().length", db))

	// Try mongosh first, then mongo
	out, err := runResolvedCommand(ctx, "mongosh", cfg, "", evalArgs, nil)
	if err != nil {
		out, err = runResolvedCommand(ctx, "mongo", cfg, "", evalArgs, nil)
	}
	if err != nil {
		return 0
	}

	var count int
	fmt.Sscanf(strings.TrimSpace(out), "%d", &count)
	return count
}
