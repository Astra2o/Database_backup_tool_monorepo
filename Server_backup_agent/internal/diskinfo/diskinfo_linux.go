//go:build linux

package diskinfo

import (
	"bufio"
	"fmt"
	"os"
	"sort"
	"strings"
	"syscall"
)

// usableFSTypes is the whitelist of "real" filesystems we offer the
// user as backup destinations. Everything else (tmpfs, proc, sysfs,
// cgroup, devtmpfs, …) is silently filtered out — those are pseudo
// filesystems that are either RAM-backed (data would vanish on
// reboot), kernel-only, or have no meaningful capacity to report.
var usableFSTypes = map[string]bool{
	"ext2": true, "ext3": true, "ext4": true,
	"xfs": true, "btrfs": true, "zfs": true,
	"f2fs": true,
	"vfat": true, "ntfs": true, "exfat": true,
	"fuseblk": true, // ntfs-3g, cloud-mounted disks, etc.
	"overlay": true,
	"nfs":     true, "nfs4": true,
	"cifs": true, "smbfs": true,
}

func listUsableMounts() ([]Mount, error) {
	f, err := os.Open("/proc/mounts")
	if err != nil {
		return nil, fmt.Errorf("open /proc/mounts: %w", err)
	}
	defer f.Close()

	// /proc/mounts can repeat the same mountpoint via bind mounts; we
	// only want to surface each path once in the picker.
	seenMP := make(map[string]bool)
	var out []Mount

	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) < 4 {
			continue
		}
		device := unescapeMount(fields[0])
		mp := unescapeMount(fields[1])
		fstype := fields[2]
		opts := fields[3]

		if !usableFSTypes[fstype] {
			continue
		}
		if seenMP[mp] {
			continue
		}
		seenMP[mp] = true

		var stat syscall.Statfs_t
		if err := syscall.Statfs(mp, &stat); err != nil {
			// Mount is listed but we can't stat it (very rare; weird
			// permission setup). Skip rather than render an incomplete
			// row that would confuse the operator.
			continue
		}

		bsize := uint64(stat.Bsize)
		total := bsize * uint64(stat.Blocks)
		free := bsize * uint64(stat.Bfree)
		avail := bsize * uint64(stat.Bavail)
		var pct float64
		if total > 0 {
			pct = float64(total-free) / float64(total) * 100
		}

		ro := false
		for _, o := range strings.Split(opts, ",") {
			if o == "ro" {
				ro = true
				break
			}
		}

		out = append(out, Mount{
			Path:        mp,
			Device:      device,
			FSType:      fstype,
			TotalBytes:  total,
			FreeBytes:   free,
			AvailBytes:  avail,
			UsedPercent: pct,
			ReadOnly:    ro,
			IsLoop:      strings.HasPrefix(device, "/dev/loop"),
		})
	}
	if err := sc.Err(); err != nil {
		return nil, fmt.Errorf("read /proc/mounts: %w", err)
	}

	sort.Slice(out, func(i, j int) bool { return out[i].AvailBytes > out[j].AvailBytes })
	return out, nil
}

// unescapeMount decodes the octal-escaped form used by /proc/mounts
// (and /etc/fstab): spaces are stored as \040, tabs as \011,
// backslashes as \134, newlines as \012. Anything that doesn't look
// like a valid \NNN escape is passed through verbatim.
func unescapeMount(s string) string {
	if !strings.Contains(s, `\`) {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		if s[i] == '\\' && i+3 < len(s) {
			if c, ok := unoct(s[i+1], s[i+2], s[i+3]); ok {
				b.WriteByte(c)
				i += 3
				continue
			}
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

func unoct(a, b, c byte) (byte, bool) {
	if !isOct(a) || !isOct(b) || !isOct(c) {
		return 0, false
	}
	return ((a - '0') << 6) | ((b - '0') << 3) | (c - '0'), true
}

func isOct(b byte) bool { return b >= '0' && b <= '7' }
