//go:build !linux

package diskinfo

// listUsableMounts is a no-op on non-Linux hosts. The interactive
// disk picker falls back to a free-form path prompt when this
// returns an empty slice.
//
// Cross-platform mount enumeration would need Win32 GetLogicalDrives
// + GetDiskFreeSpaceEx on Windows and getmntinfo / statfs on macOS.
// ekbak's production target is Linux servers, so we deliberately
// keep the stub minimal rather than maintain three OS-specific
// code paths that are never exercised in production.
func listUsableMounts() ([]Mount, error) {
	return nil, nil
}
