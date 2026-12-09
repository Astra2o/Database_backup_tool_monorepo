//go:build linux

package diskinfo

import "testing"

func TestUnescapeMount(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{`/dev/sda1`, `/dev/sda1`},
		{`/no-escape`, `/no-escape`},
		{`/mnt/has\040space`, `/mnt/has space`},
		{`/foo\134bar`, `/foo\bar`},
		{`/mixed\040x\011y`, "/mixed x\ty"},
		// invalid escape (non-octal) passes through verbatim
		{`/weird\999tail`, `/weird\999tail`},
	}
	for _, c := range cases {
		if got := unescapeMount(c.in); got != c.want {
			t.Errorf("unescapeMount(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}

func TestMountContaining(t *testing.T) {
	mounts := []Mount{
		{Path: "/"},
		{Path: "/home"},
		{Path: "/home1"},
		{Path: "/mnt/vol-us-2"},
	}
	cases := []struct {
		target string
		want   string
	}{
		{"/var/lib/ekbak/x", "/"},
		{"/home/user1/file", "/home"},
		{"/home1", "/home1"},
		{"/home1/ekbak-temp", "/home1"},
		// /home1 must NOT prefix-match /home12 — a naive
		// strings.HasPrefix check would route /home12/foo to /home1
		// instead of /.
		{"/home12/foo", "/"},
		{"/mnt/vol-us-2/x", "/mnt/vol-us-2"},
		{"/", "/"},
	}
	for _, c := range cases {
		idx, ok := MountContaining(mounts, c.target)
		if !ok {
			t.Errorf("MountContaining(%q) = false, want %q", c.target, c.want)
			continue
		}
		if mounts[idx].Path != c.want {
			t.Errorf("MountContaining(%q) = %q, want %q", c.target, mounts[idx].Path, c.want)
		}
	}
}

func TestListUsableMounts_OnHost(t *testing.T) {
	mounts, err := listUsableMounts()
	if err != nil {
		t.Fatalf("listUsableMounts: %v", err)
	}
	if len(mounts) == 0 {
		t.Skip("no usable mounts on this host — skipping (CI sandbox?)")
	}
	for _, m := range mounts {
		if m.Path == "" || m.FSType == "" {
			t.Errorf("incomplete mount entry: %+v", m)
		}
		if !usableFSTypes[m.FSType] {
			t.Errorf("mount %q has filtered-out FS type %q", m.Path, m.FSType)
		}
	}
}
