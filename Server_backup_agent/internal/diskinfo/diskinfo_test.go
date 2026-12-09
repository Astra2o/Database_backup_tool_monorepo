package diskinfo

import (
	"os"
	"path/filepath"
	"testing"
)

func TestHumanBytes(t *testing.T) {
	cases := []struct {
		in   uint64
		want string
	}{
		{0, "0 B"},
		{1, "1 B"},
		{1023, "1023 B"},
		{1024, "1.0 KiB"},
		{1536, "1.5 KiB"},
		{1024 * 1024, "1.0 MiB"},
		{5 * 1024 * 1024 * 1024, "5.0 GiB"},
		{120 * 1024 * 1024 * 1024, "120.0 GiB"},
		{1024 * 1024 * 1024 * 1024, "1.0 TiB"},
	}
	for _, c := range cases {
		if got := HumanBytes(c.in); got != c.want {
			t.Errorf("HumanBytes(%d) = %q, want %q", c.in, got, c.want)
		}
	}
}

func TestMountContaining_Empty(t *testing.T) {
	if _, ok := MountContaining(nil, "/var/lib"); ok {
		t.Error("MountContaining(nil) should report not-found")
	}
}

func TestWriteTest_Pass(t *testing.T) {
	dir := t.TempDir()
	if err := WriteTest(dir); err != nil {
		t.Fatalf("WriteTest(%q) = %v, want nil", dir, err)
	}
}

func TestWriteTest_CreatesMissingDir(t *testing.T) {
	parent := t.TempDir()
	nested := filepath.Join(parent, "nested", "ekbak-temp")
	if err := WriteTest(nested); err != nil {
		t.Fatalf("WriteTest(%q) = %v, want nil (should create dir)", nested, err)
	}
	if _, err := os.Stat(nested); err != nil {
		t.Errorf("expected %q to exist after WriteTest, got stat err: %v", nested, err)
	}
}

func TestWriteTest_CleansUpProbeFile(t *testing.T) {
	dir := t.TempDir()
	if err := WriteTest(dir); err != nil {
		t.Fatalf("WriteTest = %v", err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("ReadDir: %v", err)
	}
	for _, e := range entries {
		if filepath.Ext(e.Name()) == "" && len(e.Name()) > 1 && e.Name()[0] == '.' {
			t.Errorf("probe file %q left behind in %q", e.Name(), dir)
		}
	}
}
