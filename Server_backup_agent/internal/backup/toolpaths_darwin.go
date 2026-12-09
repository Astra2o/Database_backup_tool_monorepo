//go:build darwin
// +build darwin

package backup

// knownLocations returns hardcoded bin directories likely to contain
// the tools for `group`, in priority order. Tier 2 of the resolver.
func knownLocations(group string) []string {
	switch group {
	case GroupMySQL:
		return []string{
			"/opt/homebrew/bin",            // Apple Silicon Homebrew
			"/opt/homebrew/opt/mysql/bin",  // keg-only formula
			"/opt/homebrew/opt/mysql-client/bin",
			"/usr/local/bin",                // Intel Homebrew
			"/usr/local/mysql/bin",          // .pkg installer
			"/Applications/MAMP/Library/bin",
		}
	case GroupPostgres:
		return []string{
			"/opt/homebrew/bin",
			"/opt/homebrew/opt/libpq/bin",
			"/usr/local/bin",
			"/Applications/Postgres.app/Contents/Versions/latest/bin",
		}
	case GroupMongo:
		return []string{
			"/opt/homebrew/bin",
			"/usr/local/bin",
		}
	}
	return nil
}

// globPatterns returns full-file glob patterns for binaries that live
// in versioned directories. Tier 3 of the resolver.
func globPatterns(name string) []string {
	switch ToolGroup(name) {
	case GroupPostgres:
		return []string{
			"/Applications/Postgres.app/Contents/Versions/*/bin/" + name,
			"/opt/homebrew/Cellar/postgresql*/*/bin/" + name,
			"/usr/local/Cellar/postgresql*/*/bin/" + name,
		}
	case GroupMySQL:
		return []string{
			"/opt/homebrew/Cellar/mysql*/*/bin/" + name,
			"/usr/local/Cellar/mysql*/*/bin/" + name,
		}
	}
	return nil
}

// walkRoots returns parent directories to bound a Tier 4 WalkDir
// search.
func walkRoots(group string) []string {
	return []string{
		"/usr/local",
		"/opt/homebrew",
		"/Applications/MAMP",
		"/Applications/Postgres.app",
	}
}
