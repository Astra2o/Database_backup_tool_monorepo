package backup

import "fmt"

// InstallHint returns a one-line, distro-aware install command (or
// guidance) for the given tool group when it can't be found on the
// host. Returned string is safe to surface in API responses and UI.
//
// Falls back to a generic vendor link if the system signals are too
// fuzzy to recommend a specific package manager command.
func InstallHint(group string, sys SystemInfo) string {
	switch sys.OS {
	case "linux":
		return linuxInstallHint(group, sys)
	case "darwin":
		return darwinInstallHint(group)
	case "windows":
		return windowsInstallHint(group, sys)
	}
	return genericVendorHint(group)
}

func linuxInstallHint(group string, sys SystemInfo) string {
	switch sys.PkgMgr {
	case "apt":
		switch group {
		case GroupMySQL:
			return "Run: sudo apt update && sudo apt install -y mysql-client"
		case GroupPostgres:
			return "Run: sudo apt update && sudo apt install -y postgresql-client"
		case GroupMongo:
			return "Run: sudo apt update && sudo apt install -y mongodb-database-tools"
		}
	case "dnf":
		switch group {
		case GroupMySQL:
			return "Run: sudo dnf install -y mariadb (or mysql-community-client from MySQL repo)"
		case GroupPostgres:
			return "Run: sudo dnf install -y postgresql (PGDG users: sudo dnf install -y postgresql16)"
		case GroupMongo:
			return "Run: sudo dnf install -y mongodb-database-tools"
		}
	case "pacman":
		switch group {
		case GroupMySQL:
			return "Run: sudo pacman -S mariadb-clients"
		case GroupPostgres:
			return "Run: sudo pacman -S postgresql"
		case GroupMongo:
			return "Run: sudo pacman -S mongodb-tools"
		}
	case "zypper":
		switch group {
		case GroupMySQL:
			return "Run: sudo zypper install mariadb-client"
		case GroupPostgres:
			return "Run: sudo zypper install postgresql"
		}
	case "apk":
		switch group {
		case GroupMySQL:
			return "Run: sudo apk add mariadb-client"
		case GroupPostgres:
			return "Run: sudo apk add postgresql-client"
		}
	}
	return genericVendorHint(group)
}

func darwinInstallHint(group string) string {
	switch group {
	case GroupMySQL:
		return "Run: brew install mysql-client && brew link mysql-client --force"
	case GroupPostgres:
		return "Run: brew install postgresql@16"
	case GroupMongo:
		return "Run: brew tap mongodb/brew && brew install mongodb-database-tools"
	}
	return genericVendorHint(group)
}

func windowsInstallHint(group string, sys SystemInfo) string {
	switch sys.Stack {
	case "xampp":
		switch group {
		case GroupMySQL:
			return `XAMPP detected. Make sure C:\xampp\mysql\bin exists, or set tool_paths.mysql in config.json to point at it.`
		}
	case "wamp":
		switch group {
		case GroupMySQL:
			return `WAMP detected. The MySQL client lives under C:\wamp64\bin\mysql\mysql<version>\bin — set tool_paths.mysql in config.json or add it to PATH.`
		}
	case "laragon":
		switch group {
		case GroupMySQL:
			return `Laragon detected. The MySQL client lives under C:\laragon\bin\mysql\mysql-<version>\bin — set tool_paths.mysql in config.json or add it to PATH.`
		}
	case "mamp":
		switch group {
		case GroupMySQL:
			return `MAMP detected. Set tool_paths.mysql in config.json to C:\MAMP\bin\mysql\bin.`
		}
	}
	switch group {
	case GroupMySQL:
		return "Install MySQL Community Tools from https://dev.mysql.com/downloads/installer/ (only the 'MySQL Shell' / 'Client' components are needed)."
	case GroupPostgres:
		return "Install PostgreSQL from https://www.enterprisedb.com/downloads/postgres-postgresql-downloads (the command-line tools include pg_dump and psql)."
	case GroupMongo:
		return "Install MongoDB Database Tools from https://www.mongodb.com/try/download/database-tools."
	}
	return genericVendorHint(group)
}

func genericVendorHint(group string) string {
	switch group {
	case GroupMySQL:
		return "Install the MySQL command-line client (mysql + mysqldump) and ensure it's on PATH."
	case GroupPostgres:
		return "Install the PostgreSQL command-line tools (psql + pg_dump) and ensure they're on PATH."
	case GroupMongo:
		return "Install MongoDB Database Tools (mongodump) and ensure it's on PATH."
	}
	return fmt.Sprintf("Install the command-line tools for %q and add them to PATH.", group)
}
