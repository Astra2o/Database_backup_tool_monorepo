//go:build linux
// +build linux

package backup

// knownLocations returns hardcoded bin directories likely to contain
// the tools for `group`, in priority order. Tier 2 of the resolver.
func knownLocations(group string) []string {
	switch group {
	case GroupMySQL:
		return []string{
			"/usr/bin",
			"/usr/local/bin",
			"/usr/local/mysql/bin",
			"/opt/lampp/bin", // XAMPP for Linux
			"/snap/bin",
			"/home/linuxbrew/.linuxbrew/bin",
		}
	case GroupPostgres:
		return []string{
			"/usr/bin",
			"/usr/local/bin",
			"/usr/local/pgsql/bin",
			"/opt/lampp/bin",
			"/snap/bin",
			"/home/linuxbrew/.linuxbrew/bin",
		}
	case GroupMongo:
		return []string{
			"/usr/bin",
			"/usr/local/bin",
			"/snap/bin",
			"/home/linuxbrew/.linuxbrew/bin",
		}
	}
	return nil
}

// globPatterns returns full-file glob patterns for binaries that live
// in versioned directories (notably PGDG postgres on RHEL family).
// Tier 3 of the resolver.
func globPatterns(name string) []string {
	switch ToolGroup(name) {
	case GroupPostgres:
		return []string{
			"/usr/pgsql-*/bin/" + name,
			"/opt/postgresql/*/bin/" + name,
		}
	case GroupMySQL:
		return []string{
			"/opt/mysql/*/bin/" + name,
		}
	case GroupMongo:
		return []string{
			"/opt/mongodb/*/bin/" + name,
		}
	}
	return nil
}

// walkRoots returns parent directories to bound a Tier 4 WalkDir
// search.
func walkRoots(group string) []string {
	return []string{
		"/usr/local",
		"/opt",
		"/snap",
	}
}
