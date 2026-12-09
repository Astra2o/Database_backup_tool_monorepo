package backup

import (
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	zipfork "github.com/yeka/zip"
)

// makeDumpTree lays down a small fake "dumps" directory that mirrors
// what DumpMySQL / DumpPostgres / DumpMongo produce in production —
// a couple of small text files plus one .gz to exercise the
// pre-compressed Store branch in zipMethodFor.
func makeDumpTree(t *testing.T, root string) map[string]string {
	t.Helper()
	files := map[string]string{
		"app.sql":      "CREATE TABLE users (id INT PRIMARY KEY);",
		"logs.sql":     "INSERT INTO logs (msg) VALUES ('hello');",
		"meta.json.gz": "<<gzip-bytes-go-here>>",
	}
	for name, body := range files {
		full := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(full), 0750); err != nil {
			t.Fatalf("mkdir %s: %v", full, err)
		}
		if err := os.WriteFile(full, []byte(body), 0640); err != nil {
			t.Fatalf("write %s: %v", full, err)
		}
	}
	return files
}

// assertZipEntries opens dst (optionally with password) and asserts
// every entry in want appears with matching content. yeka/zip's
// reader is API-compatible with archive/zip and also reads
// unencrypted archives, so a single helper covers both modes.
func assertZipEntries(t *testing.T, dst, password string, want map[string]string) {
	t.Helper()

	rc, err := zipfork.OpenReader(dst)
	if err != nil {
		t.Fatalf("OpenReader: %v", err)
	}
	defer rc.Close()

	if got, w := len(rc.File), len(want); got != w {
		t.Fatalf("entry count mismatch: got %d, want %d", got, w)
	}

	for _, f := range rc.File {
		expected, ok := want[f.Name]
		if !ok {
			t.Errorf("unexpected entry in zip: %q", f.Name)
			continue
		}
		if password != "" {
			f.SetPassword(password)
			if !f.IsEncrypted() {
				t.Errorf("entry %q expected encrypted, but IsEncrypted=false", f.Name)
			}
		} else if f.IsEncrypted() {
			t.Errorf("entry %q expected unencrypted, but IsEncrypted=true", f.Name)
		}
		r, err := f.Open()
		if err != nil {
			t.Errorf("open %q: %v", f.Name, err)
			continue
		}
		body, err := io.ReadAll(r)
		_ = r.Close()
		if err != nil {
			t.Errorf("read %q: %v", f.Name, err)
			continue
		}
		if string(body) != expected {
			t.Errorf("body mismatch for %q: got %q, want %q", f.Name, string(body), expected)
		}
	}
}

func TestZipFolderUnencrypted(t *testing.T) {
	tempDir := t.TempDir()
	src := filepath.Join(tempDir, "dumps")
	files := makeDumpTree(t, src)

	dst := filepath.Join(tempDir, "backup.zip")
	if err := ZipFolder(src, dst, ""); err != nil {
		t.Fatalf("ZipFolder: %v", err)
	}
	assertZipEntries(t, dst, "", files)
}

func TestZipFolderEncryptedRoundTrip(t *testing.T) {
	tempDir := t.TempDir()
	src := filepath.Join(tempDir, "dumps")
	files := makeDumpTree(t, src)

	const password = "S3cret!Backup-2026"
	dst := filepath.Join(tempDir, "backup.zip")
	if err := ZipFolder(src, dst, password); err != nil {
		t.Fatalf("ZipFolder: %v", err)
	}

	// Sanity: the encrypted zip should NOT contain the plaintext we
	// fed in — guards against a regression where encryption silently
	// turns into Store + plaintext.
	encBytes, err := os.ReadFile(dst)
	if err != nil {
		t.Fatalf("read zip: %v", err)
	}
	for _, body := range files {
		if len(body) >= 8 && strings.Contains(string(encBytes), body) {
			t.Errorf("encrypted zip leaks plaintext substring %q", body)
		}
	}

	// Correct password decrypts every entry.
	assertZipEntries(t, dst, password, files)
}

func TestZipFolderEncryptedWrongPasswordFails(t *testing.T) {
	tempDir := t.TempDir()
	src := filepath.Join(tempDir, "dumps")
	makeDumpTree(t, src)

	dst := filepath.Join(tempDir, "backup.zip")
	if err := ZipFolder(src, dst, "S3cret!Backup-2026"); err != nil {
		t.Fatalf("ZipFolder: %v", err)
	}

	rc, err := zipfork.OpenReader(dst)
	if err != nil {
		t.Fatalf("OpenReader: %v", err)
	}
	defer rc.Close()

	if len(rc.File) == 0 {
		t.Fatalf("zip is empty")
	}

	// Try to decrypt the first entry with the wrong password —
	// either Open should fail, or read should fail.
	f := rc.File[0]
	f.SetPassword("definitely-not-the-right-one")
	r, openErr := f.Open()
	if openErr != nil {
		return
	}
	_, readErr := io.ReadAll(r)
	_ = r.Close()
	if readErr == nil {
		t.Errorf("decryption with wrong password unexpectedly succeeded for %q", f.Name)
	}
}

func TestValidateZipPassword(t *testing.T) {
	cases := []struct {
		name     string
		password string
		wantErr  bool
	}{
		{"empty (legacy unencrypted)", "", false},
		{"too short (7 chars)", "1234567", true},
		{"min length (8 chars)", "abcd1234", false},
		{"max length (128 chars)", strings.Repeat("a", 128), false},
		{"too long (129 chars)", strings.Repeat("a", 129), true},
		{"control char (\\x01)", "abcd1234\x01", true},
		{"null byte", "abcd1234\x00extra", true},
		{"DEL (\\x7F)", "abcd1234\x7f", true},
		{"non-ASCII (é)", "abcd1234é", true},
		{"all printable ASCII", `abcd1234!@#$%^&*()_+-=[]{}\|;:'",.<>/?`, false},
		{"spaces (printable)", "  pass  word  ", false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := ValidateZipPassword(tc.password)
			if (err != nil) != tc.wantErr {
				t.Errorf("ValidateZipPassword(%q): wantErr=%v, gotErr=%v",
					tc.password, tc.wantErr, err)
			}
		})
	}
}
