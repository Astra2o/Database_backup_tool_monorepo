package backup

import (
	"runtime"
	"strings"
)

// Tool group keys used inside Config.ToolPaths and the layered
// resolver. A "group" is a family of related binaries that always
// ship together in the same install directory (e.g. mysql.exe and
// mysqldump.exe). Resolving any one of them unlocks the rest.
const (
	GroupMySQL    = "mysql"
	GroupPostgres = "postgres"
	GroupMongo    = "mongo"
)

// EngineGroup maps an engine name (as seen in EngineConfig.Engine) to
// the resolver group key. Returns "" for unsupported engines.
func EngineGroup(engine string) string {
	switch strings.ToLower(strings.TrimSpace(engine)) {
	case "mysql", "mariadb":
		return GroupMySQL
	case "postgres", "postgresql":
		return GroupPostgres
	case "mongo", "mongodb":
		return GroupMongo
	}
	return ""
}

// ToolGroup maps a binary name (mysql, mysqldump, psql, pg_dump,
// mongodump, mongosh, ...) to its resolver group key. Returns "" for
// unrecognised binaries — the resolver falls back to LookPath only.
func ToolGroup(name string) string {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case "mysql", "mysqldump", "mariadb", "mariadb-dump":
		return GroupMySQL
	case "psql", "pg_dump", "pg_dumpall":
		return GroupPostgres
	case "mongodump", "mongosh", "mongo", "mongorestore":
		return GroupMongo
	}
	return ""
}

// ExeName appends the platform-specific executable extension to a bare
// binary name. On Windows that's ".exe"; everywhere else it's the
// name unchanged. Idempotent — already-suffixed names pass through.
func ExeName(name string) string {
	if runtime.GOOS != "windows" {
		return name
	}
	lower := strings.ToLower(name)
	if strings.HasSuffix(lower, ".exe") || strings.HasSuffix(lower, ".cmd") || strings.HasSuffix(lower, ".bat") {
		return name
	}
	return name + ".exe"
}
