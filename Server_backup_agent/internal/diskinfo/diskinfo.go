// Package diskinfo enumerates the host's mounted filesystems and
// exposes helpers for presenting them to the user.
//
// Two main jobs:
//
//  1. ListUsableMounts() — Linux-only enumeration of "real storage"
//     filesystems (ext*, xfs, btrfs, NFS, cifs, ...). Tmpfs, proc,
//     cgroup, sysfs and similar pseudo-filesystems are filtered out
//     because they are never useful destinations for backup workspace.
//
//  2. WriteTest()       — quick probe that the calling process can
//     actually create a file in a chosen directory. The interactive
//     "ekbak config" picker uses it to fail fast with an actionable
//     "sudo chown ekbak:ekbak …" hint instead of waiting until the
//     middle of a backup to find out the agent can't write there.
//
// On non-Linux hosts the listUsableMounts() build returns an empty
// slice — callers should treat that as "fall back to a free-form
// path prompt".
package diskinfo

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Mount describes a single mounted filesystem and its capacity.
//
// The two free-space fields exist because Linux ext4/xfs reserve a
// small fraction of every filesystem (5% by default) for the root
// user. `df` reports the unreserved part as "Avail", which is what
// the unprivileged ekbak service can actually use — so AvailBytes,
// not FreeBytes, is what we surface in the disk picker.
type Mount struct {
	Path        string // mount point, e.g. "/home1"
	Device      string // source device, e.g. "/dev/vdb"
	FSType      string // filesystem type, e.g. "ext4"
	TotalBytes  uint64
	FreeBytes   uint64 // free incl. root-reserve blocks
	AvailBytes  uint64 // free space usable by non-root (matches df's "Avail")
	UsedPercent float64
	ReadOnly    bool
	IsLoop      bool // /dev/loop* — usually a small image-backed mount
}

// ListUsableMounts returns the real-storage filesystems on this host,
// sorted by AvailBytes descending so the most spacious disk is first
// — the natural ordering for an interactive picker.
//
// On non-Linux hosts the call returns (nil, nil); callers should
// treat an empty list as "fallback to a free-form path prompt".
func ListUsableMounts() ([]Mount, error) {
	return listUsableMounts()
}

// WriteTest verifies the calling process can actually create a file in
// dir. It creates a short-lived `.ekbak-write-test-<pid>-<unix>` file,
// writes one byte, fsyncs, and removes it. Returns nil if every step
// succeeded.
//
// If dir does not exist, WriteTest first attempts to create it with
// mode 0750 — so callers don't have to MkdirAll separately. This
// matches what the interactive picker actually wants to know: "if I
// save this path in config.json and the agent later writes a dump
// here, will it work?"
func WriteTest(dir string) error {
	if err := os.MkdirAll(dir, 0750); err != nil {
		return fmt.Errorf("create directory %q: %w", dir, err)
	}
	name := fmt.Sprintf(".ekbak-write-test-%d-%d", os.Getpid(), time.Now().UnixNano())
	probe := filepath.Join(dir, name)

	f, err := os.OpenFile(probe, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0600)
	if err != nil {
		return fmt.Errorf("create probe file: %w", err)
	}
	if _, err := f.Write([]byte{0}); err != nil {
		_ = f.Close()
		_ = os.Remove(probe)
		return fmt.Errorf("write probe file: %w", err)
	}
	_ = f.Sync()
	if err := f.Close(); err != nil {
		_ = os.Remove(probe)
		return fmt.Errorf("close probe file: %w", err)
	}
	if err := os.Remove(probe); err != nil {
		return fmt.Errorf("remove probe file: %w", err)
	}
	return nil
}

// HumanBytes formats a byte count in 1024-based units ("1.5 GiB").
// Mirrors the formatting `df -h` uses so the picker output feels
// familiar to anyone who has read `df` output before.
func HumanBytes(b uint64) string {
	const unit = 1024
	if b < unit {
		return fmt.Sprintf("%d B", b)
	}
	div, exp := uint64(unit), 0
	for n := b / unit; n >= unit; n /= unit {
		div *= unit
		exp++
	}
	return fmt.Sprintf("%.1f %ciB", float64(b)/float64(div), "KMGTPE"[exp])
}

// MountContaining returns the index of the mount whose Path is the
// longest prefix of target, plus a found flag. Used by the picker
// to highlight the user's current temp_backup_dir with a ★ marker.
//
// The longest-prefix rule matters because "/home" and "/home1" are
// distinct mounts: a target like "/home1/ekbak-temp" must resolve
// to "/home1", not "/home" (which is only a string prefix, not a
// real path-component prefix).
func MountContaining(mounts []Mount, target string) (int, bool) {
	abs, err := filepath.Abs(target)
	if err != nil {
		abs = target
	}
	abs = filepath.Clean(abs)
	sep := string(filepath.Separator)

	bestIdx := -1
	bestLen := -1
	for i, m := range mounts {
		mp := filepath.Clean(m.Path)
		match := false
		switch {
		case mp == abs:
			match = true
		case mp == sep && strings.HasPrefix(abs, sep):
			// root mount matches every absolute path
			match = true
		case strings.HasPrefix(abs, mp+sep):
			match = true
		}
		if match && len(mp) > bestLen {
			bestIdx = i
			bestLen = len(mp)
		}
	}
	if bestIdx < 0 {
		return -1, false
	}
	return bestIdx, true
}
