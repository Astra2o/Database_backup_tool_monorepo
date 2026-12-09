package backup

import (
	"os"
	"path/filepath"
	"testing"

	"server-backup-agent/internal/api"
)

// writeFile is a small helper to lay down a zip-shaped source file
// for the queue tests. The contents are arbitrary — only WriteEntry
// cares about whether the file exists and is renameable.
func writeFile(t *testing.T, path string, contents []byte) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0750); err != nil {
		t.Fatalf("mkdir for source zip: %v", err)
	}
	if err := os.WriteFile(path, contents, 0640); err != nil {
		t.Fatalf("write source zip: %v", err)
	}
}

func sampleMeta(jobID string) EntryMetadata {
	return EntryMetadata{
		JobID:     jobID,
		SizeBytes: 1234,
		Sha256:    "deadbeef",
		DBCount:   2,
		Partial:   false,
		Manifest: api.BackupManifest{
			Databases: []api.ManifestDatabase{
				{DB: "app", Engine: "mysql", Size: 800, Tables: 3},
				{DB: "logs", Engine: "mysql", Size: 434, Tables: 1},
			},
			Failed: []api.ManifestFailed{},
		},
		ScheduledFor: "2026-06-04T12:00:00Z",
	}
}

func TestWriteEntryReadEntryRoundTrip(t *testing.T) {
	tempDir := t.TempDir()
	jobID := "job-roundtrip"

	src := filepath.Join(tempDir, "scratch", "backup.zip")
	writeFile(t, src, []byte("zip-bytes-here"))

	if err := WriteEntry(tempDir, jobID, src, sampleMeta(jobID)); err != nil {
		t.Fatalf("WriteEntry: %v", err)
	}

	if _, err := os.Stat(src); !os.IsNotExist(err) {
		t.Fatalf("source zip should have been moved/removed; stat err=%v", err)
	}

	got, zipPath, err := ReadEntry(tempDir, jobID)
	if err != nil {
		t.Fatalf("ReadEntry: %v", err)
	}
	if got.JobID != jobID {
		t.Errorf("JobID mismatch: got %q, want %q", got.JobID, jobID)
	}
	if got.SizeBytes != 1234 {
		t.Errorf("SizeBytes mismatch: got %d", got.SizeBytes)
	}
	if got.Sha256 != "deadbeef" {
		t.Errorf("Sha256 mismatch: got %q", got.Sha256)
	}
	if len(got.Manifest.Databases) != 2 {
		t.Errorf("Manifest.Databases lost in round-trip: got %d", len(got.Manifest.Databases))
	}
	if got.CreatedAt.IsZero() {
		t.Error("CreatedAt should be stamped by WriteEntry")
	}
	if zipPath != ZipPath(tempDir, jobID) {
		t.Errorf("zip path mismatch: %q vs %q", zipPath, ZipPath(tempDir, jobID))
	}
	if _, err := os.Stat(zipPath); err != nil {
		t.Errorf("staged zip should exist: %v", err)
	}
}

func TestWriteEntryOverwritesPriorJob(t *testing.T) {
	tempDir := t.TempDir()
	jobID := "job-overwrite"

	src1 := filepath.Join(tempDir, "scratch1", "backup.zip")
	writeFile(t, src1, []byte("first"))
	if err := WriteEntry(tempDir, jobID, src1, sampleMeta(jobID)); err != nil {
		t.Fatalf("first WriteEntry: %v", err)
	}

	// Mutate the meta so the round-trip detects which write won.
	meta2 := sampleMeta(jobID)
	meta2.Sha256 = "cafecafe"
	meta2.SizeBytes = 9999

	src2 := filepath.Join(tempDir, "scratch2", "backup.zip")
	writeFile(t, src2, []byte("second"))
	if err := WriteEntry(tempDir, jobID, src2, meta2); err != nil {
		t.Fatalf("second WriteEntry: %v", err)
	}

	got, zipPath, err := ReadEntry(tempDir, jobID)
	if err != nil {
		t.Fatalf("ReadEntry after overwrite: %v", err)
	}
	if got.Sha256 != "cafecafe" || got.SizeBytes != 9999 {
		t.Errorf("overwrite did not stick: got sha=%q size=%d", got.Sha256, got.SizeBytes)
	}
	body, err := os.ReadFile(zipPath)
	if err != nil {
		t.Fatalf("read staged zip: %v", err)
	}
	if string(body) != "second" {
		t.Errorf("staged zip body not overwritten: got %q", string(body))
	}
}

func TestDeleteEntryIsIdempotent(t *testing.T) {
	tempDir := t.TempDir()
	jobID := "job-delete"

	src := filepath.Join(tempDir, "scratch", "backup.zip")
	writeFile(t, src, []byte("zip"))
	if err := WriteEntry(tempDir, jobID, src, sampleMeta(jobID)); err != nil {
		t.Fatalf("WriteEntry: %v", err)
	}

	if err := DeleteEntry(tempDir, jobID); err != nil {
		t.Fatalf("first DeleteEntry: %v", err)
	}
	if err := DeleteEntry(tempDir, jobID); err != nil {
		t.Fatalf("second DeleteEntry should be a no-op: %v", err)
	}

	if _, err := os.Stat(ZipPath(tempDir, jobID)); !os.IsNotExist(err) {
		t.Errorf("zip should be gone after Delete; stat err=%v", err)
	}
	if _, err := os.Stat(MetaPath(tempDir, jobID)); !os.IsNotExist(err) {
		t.Errorf("meta should be gone after Delete; stat err=%v", err)
	}
}

func TestReadEntryMissingZipReportsNotExist(t *testing.T) {
	tempDir := t.TempDir()
	_, _, err := ReadEntry(tempDir, "never-staged")
	if !os.IsNotExist(err) {
		t.Fatalf("expected os.IsNotExist, got %v", err)
	}
}

func TestListEntriesSkipsHalfWritten(t *testing.T) {
	tempDir := t.TempDir()

	// Two complete entries.
	for _, jobID := range []string{"job-a", "job-b"} {
		src := filepath.Join(tempDir, "scratch-"+jobID, "backup.zip")
		writeFile(t, src, []byte("z"))
		if err := WriteEntry(tempDir, jobID, src, sampleMeta(jobID)); err != nil {
			t.Fatalf("WriteEntry %s: %v", jobID, err)
		}
	}
	// One half-written entry: meta exists but zip does not.
	if err := os.WriteFile(MetaPath(tempDir, "job-orphan"), []byte("{}"), 0640); err != nil {
		t.Fatalf("write orphan meta: %v", err)
	}

	entries, err := ListEntries(tempDir)
	if err != nil {
		t.Fatalf("ListEntries: %v", err)
	}
	if len(entries) != 2 {
		t.Fatalf("expected 2 complete entries, got %d", len(entries))
	}

	seen := map[string]bool{}
	for _, e := range entries {
		seen[e.JobID] = true
	}
	if !seen["job-a"] || !seen["job-b"] {
		t.Errorf("missing expected entries; saw %v", seen)
	}
	if seen["job-orphan"] {
		t.Error("orphaned meta (no zip) should not appear in ListEntries")
	}
}

func TestListEntriesOnMissingDirReturnsEmpty(t *testing.T) {
	tempDir := t.TempDir()
	// Don't create the queue dir at all — exercise the os.IsNotExist branch.
	entries, err := ListEntries(tempDir)
	if err != nil {
		t.Fatalf("ListEntries on empty parent: %v", err)
	}
	if len(entries) != 0 {
		t.Errorf("expected 0 entries, got %d", len(entries))
	}
}
