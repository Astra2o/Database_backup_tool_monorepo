package backup

import (
	"bufio"
	"os"
	"runtime"
	"strings"
	"sync"

	"server-backup-agent/internal/api"
)

// SystemInfo is re-exported from the api package so callers inside
// the backup package can keep their imports tidy. The canonical type
// lives in api so it can be embedded in API request/response shapes
// without creating a circular dependency.
type SystemInfo = api.SystemInfo

var (
	sysInfoOnce   sync.Once
	cachedSysInfo SystemInfo
)

// DetectSystem returns a snapshot of host metadata. The result is
// computed once on first call and cached for the lifetime of the
// process — these signals don't change without a reboot.
func DetectSystem() SystemInfo {
	sysInfoOnce.Do(func() {
		cachedSysInfo = computeSystemInfo()
	})
	return cachedSysInfo
}

func computeSystemInfo() SystemInfo {
	info := SystemInfo{
		OS:   runtime.GOOS,
		Arch: runtime.GOARCH,
	}

	switch runtime.GOOS {
	case "linux":
		fillLinuxInfo(&info)
	case "windows":
		fillWindowsInfo(&info)
	case "darwin":
		fillDarwinInfo(&info)
	}

	return info
}

func fillLinuxInfo(info *SystemInfo) {
	osRelease := readOsRelease("/etc/os-release")
	info.Distro = strings.ToLower(strings.TrimSpace(osRelease["ID"]))
	info.DistroVer = strings.TrimSpace(osRelease["VERSION_ID"])
	info.PkgMgr = pkgMgrForDistro(info.Distro, osRelease["ID_LIKE"])
	info.Version = strings.TrimSpace(osRelease["PRETTY_NAME"])
	info.Stack = detectLinuxStack()
}

func fillWindowsInfo(info *SystemInfo) {
	info.Stack = detectWindowsStack()
}

func fillDarwinInfo(info *SystemInfo) {
	if _, err := os.Stat("/opt/homebrew/bin/brew"); err == nil {
		info.PkgMgr = "brew"
	} else if _, err := os.Stat("/usr/local/bin/brew"); err == nil {
		info.PkgMgr = "brew"
	}
	info.Stack = detectDarwinStack()
}

func readOsRelease(path string) map[string]string {
	out := map[string]string{}
	f, err := os.Open(path)
	if err != nil {
		return out
	}
	defer f.Close()

	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		key, val, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		val = strings.Trim(val, `"'`)
		out[strings.TrimSpace(key)] = val
	}
	return out
}

func pkgMgrForDistro(id, idLike string) string {
	check := strings.ToLower(id + " " + idLike)
	switch {
	case strings.Contains(check, "ubuntu"), strings.Contains(check, "debian"):
		return "apt"
	case strings.Contains(check, "fedora"), strings.Contains(check, "rhel"),
		strings.Contains(check, "centos"), strings.Contains(check, "almalinux"),
		strings.Contains(check, "rocky"), strings.Contains(check, "ol"):
		return "dnf"
	case strings.Contains(check, "arch"):
		return "pacman"
	case strings.Contains(check, "suse"), strings.Contains(check, "opensuse"):
		return "zypper"
	case strings.Contains(check, "alpine"):
		return "apk"
	}
	return ""
}

func detectLinuxStack() string {
	if _, err := os.Stat("/opt/lampp/lampp"); err == nil {
		return "xampp"
	}
	if _, err := os.Stat("/snap"); err == nil {
		return "snap"
	}
	if _, err := os.Stat("/home/linuxbrew/.linuxbrew/bin/brew"); err == nil {
		return "linuxbrew"
	}
	return "native"
}

func detectWindowsStack() string {
	candidates := []struct {
		marker string
		stack  string
	}{
		{`C:\xampp\xampp-control.exe`, "xampp"},
		{`C:\xampp\mysql\bin\mysqld.exe`, "xampp"},
		{`C:\wamp64`, "wamp"},
		{`C:\wamp`, "wamp"},
		{`C:\laragon\laragon.exe`, "laragon"},
		{`C:\laragon\bin`, "laragon"},
		{`C:\MAMP\Library\bin\mysql.exe`, "mamp"},
	}
	for _, c := range candidates {
		if _, err := os.Stat(c.marker); err == nil {
			return c.stack
		}
	}
	if _, err := os.Stat(`C:\Program Files\MySQL`); err == nil {
		return "native"
	}
	return ""
}

func detectDarwinStack() string {
	if _, err := os.Stat("/Applications/MAMP/MAMP.app"); err == nil {
		return "mamp"
	}
	if _, err := os.Stat("/Applications/Postgres.app"); err == nil {
		return "postgresapp"
	}
	if _, err := os.Stat("/opt/homebrew/bin/brew"); err == nil {
		return "homebrew"
	}
	if _, err := os.Stat("/usr/local/bin/brew"); err == nil {
		return "homebrew"
	}
	return "native"
}
