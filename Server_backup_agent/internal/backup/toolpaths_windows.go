//go:build windows
// +build windows

package backup

import (
	"os"
	"path/filepath"
)

// knownLocations returns hardcoded bin directories likely to contain
// the tools for `group`, in priority order. Tier 2 of the resolver.
func knownLocations(group string) []string {
	switch group {
	case GroupMySQL:
		return windowsExpand([]string{
			`C:\xampp\mysql\bin`,
			`C:\Program Files\MySQL\MySQL Server 8.4\bin`,
			`C:\Program Files\MySQL\MySQL Server 8.0\bin`,
			`C:\Program Files\MySQL\MySQL Server 5.7\bin`,
			`C:\Program Files\MariaDB 11.4\bin`,
			`C:\Program Files\MariaDB 10.11\bin`,
			`C:\Program Files\MariaDB 10.6\bin`,
			`C:\MAMP\bin\mysql\bin`,
			`C:\ProgramData\chocolatey\bin`,
			`${USERPROFILE}\scoop\apps\mysql\current\bin`,
			`${USERPROFILE}\scoop\shims`,
		})
	case GroupPostgres:
		return windowsExpand([]string{
			`C:\Program Files\PostgreSQL\17\bin`,
			`C:\Program Files\PostgreSQL\16\bin`,
			`C:\Program Files\PostgreSQL\15\bin`,
			`C:\Program Files\PostgreSQL\14\bin`,
			`C:\Program Files\PostgreSQL\13\bin`,
			`C:\xampp\postgresql\bin`,
		})
	case GroupMongo:
		return windowsExpand([]string{
			`C:\Program Files\MongoDB\Tools\100\bin`,
			`C:\Program Files\MongoDB\Server\7.0\bin`,
			`C:\Program Files\MongoDB\Server\6.0\bin`,
			`C:\Program Files\MongoDB\Server\5.0\bin`,
		})
	}
	return nil
}

// globPatterns returns full-file glob patterns for binaries that live
// in versioned directories Microsoft installers create. Tier 3 of the
// resolver. `name` should be the bare binary name without the .exe
// suffix — it will be appended automatically.
func globPatterns(name string) []string {
	exe := ExeName(name)
	switch ToolGroup(name) {
	case GroupMySQL:
		return []string{
			`C:\Program Files\MySQL\MySQL Server *\bin\` + exe,
			`C:\Program Files\MariaDB *\bin\` + exe,
			`C:\wamp64\bin\mysql\mysql*\bin\` + exe,
			`C:\wamp\bin\mysql\mysql*\bin\` + exe,
			`C:\laragon\bin\mysql\mysql-*\bin\` + exe,
		}
	case GroupPostgres:
		return []string{
			`C:\Program Files\PostgreSQL\*\bin\` + exe,
			`C:\wamp64\bin\postgresql\postgresql*\bin\` + exe,
			`C:\laragon\bin\postgresql\postgresql-*\bin\` + exe,
		}
	case GroupMongo:
		return []string{
			`C:\Program Files\MongoDB\Tools\*\bin\` + exe,
			`C:\Program Files\MongoDB\Server\*\bin\` + exe,
		}
	}
	return nil
}

// walkRoots returns parent directories to bound a Tier 4 WalkDir
// search. Kept narrow to avoid scanning the entire C: drive.
func walkRoots(group string) []string {
	roots := []string{
		`C:\xampp`,
		`C:\wamp64`,
		`C:\wamp`,
		`C:\laragon\bin`,
		`C:\MAMP`,
		`C:\Program Files\MySQL`,
		`C:\Program Files\MariaDB`,
		`C:\Program Files\PostgreSQL`,
		`C:\Program Files\MongoDB`,
	}
	if up := os.Getenv("USERPROFILE"); up != "" {
		roots = append(roots, filepath.Join(up, "scoop", "apps"))
	}
	return roots
}

// windowsExpand resolves ${USERPROFILE} and other env vars inside a
// list of paths, dropping entries whose env var is unset.
func windowsExpand(paths []string) []string {
	out := make([]string, 0, len(paths))
	for _, p := range paths {
		expanded := os.ExpandEnv(p)
		if expanded == "" {
			continue
		}
		out = append(out, expanded)
	}
	return out
}
