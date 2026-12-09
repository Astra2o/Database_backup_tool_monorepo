// Phase E — local zip queue.
//
// After dump + compress + sha256, the agent persists the resulting zip
// into a dedicated queue dir and waits for Monitool to grant
// `POST /api/v1/upload-now`. The queue is a flat directory layout:
//
//	<TempBackupDir>/queue/<jobID>.zip   — the staged archive
//	<TempBackupDir>/queue/<jobID>.json  — sidecar metadata used by the
//	                                     upload-now handler to drive
//	                                     `/api/backups/init|chunk|complete`
//
// Crucially, the sidecar carries everything the upload phase needs that
// can NOT be recomputed cheaply from the zip alone — the BackupManifest
// (which DBs went in vs. which failed) and the original SHA-256
// (so a re-hash isn't required on every retry).
//
// All writes are atomic via the `.tmp + rename` pattern, so a crash
// during a write leaves the previous entry intact (or, for new
// entries, leaves no half-written sidecar that ReadEntry would
// accidentally consume).
package backup

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"server-backup-agent/internal/api"
	agenterrors "server-backup-agent/internal/errors"
)

// queueSubdir is the fixed sub-folder name under TempBackupDir.
// Kept as a constant (not a config field) so operators don't have to
// pick a value when migrating to Phase E — the dump scratch space
// and the queue share the same temp_backup_dir volume by design,
// which lets WriteEntry use a same-volume `os.Rename` instead of a
// cross-device copy.
const queueSubdir = "queue"

// EntryMetadata is the sidecar JSON written next to each queued zip.
// Persisted to disk so the upload-now handler can drive the existing
// chunked-upload API without re-running the dump or re-hashing the
// archive.
type EntryMetadata struct {
	JobID         string             `json:"jobId"`
	SizeBytes     int64              `json:"sizeBytes"`
	Sha256        string             `json:"sha256"`
	DBCount       int                `json:"dbCount,omitempty"`
	Partial       bool               `json:"partial,omitempty"`
	PartialReason string             `json:"partialReason,omitempty"`
	Manifest      api.BackupManifest `json:"manifest"`
	ScheduledFor  string             `json:"scheduledFor,omitempty"`
	CreatedAt     time.Time          `json:"createdAt"`
}

// QueueDir returns the absolute path to the queue sub-folder under
// the configured temp backup dir.
func QueueDir(tempDir string) string {
	return filepath.Join(tempDir, queueSubdir)
}

// ZipPath returns the location where the staged zip lives for a job.
func ZipPath(tempDir, jobID string) string {
	return filepath.Join(QueueDir(tempDir), jobID+".zip")
}

// MetaPath returns the location of the sidecar JSON for a job.
func MetaPath(tempDir, jobID string) string {
	return filepath.Join(QueueDir(tempDir), jobID+".json")
}

// EnsureQueueDir creates the queue sub-folder if it does not exist.
// Permissions are 0750 — same posture as the rest of the agent's
// state dirs since the zip holds plaintext database dumps.
func EnsureQueueDir(tempDir string) error {
	const op = "backup.EnsureQueueDir"
	if err := os.MkdirAll(QueueDir(tempDir), 0750); err != nil {
		return agenterrors.New(agenterrors.CodeBackupQueue, op,
			"failed to create queue directory", err)
	}
	return nil
}

// WriteEntry atomically commits a finished backup into the queue:
//
//  1. Moves srcZipPath → <queue>/<jobID>.zip via `os.Rename` (same
//     volume → atomic; cross-device falls back to copy+remove which
//     is still safe because the sidecar is written last).
//  2. Writes the sidecar JSON to <queue>/<jobID>.json.tmp, fsyncs,
//     and renames into place.
//
// Any pre-existing entry for jobID is overwritten — Monitool may
// re-trigger the same job after a crash, and the freshest dump wins.
func WriteEntry(tempDir, jobID, srcZipPath string, meta EntryMetadata) error {
	const op = "backup.WriteEntry"

	if strings.TrimSpace(jobID) == "" {
		return agenterrors.New(agenterrors.CodeBackupQueue, op,
			"jobID must not be empty", nil)
	}
	if err := EnsureQueueDir(tempDir); err != nil {
		return err
	}

	dstZip := ZipPath(tempDir, jobID)

	// Try a same-volume rename first. If that fails because the
	// queue and the source live on different filesystems, fall back
	// to a stream copy. Both branches finish with the zip at dstZip
	// and srcZipPath removed.
	if err := os.Rename(srcZipPath, dstZip); err != nil {
		if copyErr := copyAndRemove(srcZipPath, dstZip); copyErr != nil {
			return agenterrors.New(agenterrors.CodeBackupQueue, op,
				fmt.Sprintf("failed to stage zip into queue (rename err: %v)", err),
				copyErr)
		}
	}

	// Stamp createdAt if the caller left it zero — keeps callers
	// simple while making the sidecar self-describing.
	if meta.CreatedAt.IsZero() {
		meta.CreatedAt = time.Now().UTC()
	}
	meta.JobID = jobID

	if err := writeMetadataAtomic(MetaPath(tempDir, jobID), meta); err != nil {
		// Roll back the staged zip so the queue is never left in an
		// inconsistent "zip without sidecar" state — ReadEntry would
		// otherwise see the zip but fail to load metadata.
		_ = os.Remove(dstZip)
		return agenterrors.New(agenterrors.CodeBackupQueue, op,
			"failed to write sidecar metadata", err)
	}
	return nil
}

// ReadEntry loads the sidecar metadata and returns the zip path for
// the given job. Returns an os.IsNotExist-compatible error when
// either file is missing so callers (notably the upload-now handler)
// can distinguish "job not staged" from "queue I/O broken".
func ReadEntry(tempDir, jobID string) (EntryMetadata, string, error) {
	const op = "backup.ReadEntry"

	zip := ZipPath(tempDir, jobID)
	if _, err := os.Stat(zip); err != nil {
		return EntryMetadata{}, "", err
	}

	data, err := os.ReadFile(MetaPath(tempDir, jobID))
	if err != nil {
		return EntryMetadata{}, "", err
	}

	var meta EntryMetadata
	if err := json.Unmarshal(data, &meta); err != nil {
		return EntryMetadata{}, "", agenterrors.New(agenterrors.CodeBackupQueue, op,
			"failed to parse sidecar metadata", err)
	}
	return meta, zip, nil
}

// DeleteEntry removes the zip + sidecar for jobID. Missing files are
// ignored so the call is idempotent — the upload-success cleanup path
// can call this without first checking which half is still present.
func DeleteEntry(tempDir, jobID string) error {
	const op = "backup.DeleteEntry"

	var firstErr error
	for _, p := range []string{ZipPath(tempDir, jobID), MetaPath(tempDir, jobID)} {
		if err := os.Remove(p); err != nil && !os.IsNotExist(err) {
			if firstErr == nil {
				firstErr = err
			}
		}
	}
	if firstErr != nil {
		return agenterrors.New(agenterrors.CodeBackupQueue, op,
			"failed to delete queue entry", firstErr)
	}
	return nil
}

// ListEntries returns every well-formed queue entry on disk. A
// "well-formed" entry is one whose zip + sidecar both load cleanly.
// Stragglers (zip without sidecar, sidecar without zip, malformed
// JSON) are silently skipped so the caller can blanket-cleanup the
// queue without a second pass.
func ListEntries(tempDir string) ([]EntryMetadata, error) {
	const op = "backup.ListEntries"

	entries, err := os.ReadDir(QueueDir(tempDir))
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, agenterrors.New(agenterrors.CodeBackupQueue, op,
			"failed to read queue directory", err)
	}

	out := make([]EntryMetadata, 0, len(entries))
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		jobID := strings.TrimSuffix(e.Name(), ".json")
		meta, _, readErr := ReadEntry(tempDir, jobID)
		if readErr != nil {
			continue
		}
		out = append(out, meta)
	}
	return out, nil
}

// writeMetadataAtomic serialises meta to JSON and renames it into
// place. Uses an O_EXCL temp file so concurrent WriteEntry calls for
// the same jobID can never interleave bytes.
func writeMetadataAtomic(target string, meta EntryMetadata) error {
	dir := filepath.Dir(target)
	if err := os.MkdirAll(dir, 0750); err != nil {
		return err
	}

	tmp, err := os.CreateTemp(dir, ".meta-*.json.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := func() { _ = os.Remove(tmpPath) }

	data, err := json.MarshalIndent(&meta, "", "  ")
	if err != nil {
		_ = tmp.Close()
		cleanup()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		cleanup()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		cleanup()
		return err
	}
	if err := tmp.Close(); err != nil {
		cleanup()
		return err
	}
	if err := os.Rename(tmpPath, target); err != nil {
		cleanup()
		return err
	}
	return nil
}

// copyAndRemove is the cross-device fallback for os.Rename in
// WriteEntry. It performs a streamed copy with sync, then removes the
// source on success. Reserved for the (rare) case where the dump
// scratch dir and the queue dir live on different volumes — usually
// they're siblings under temp_backup_dir.
func copyAndRemove(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()

	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0640)
	if err != nil {
		return err
	}

	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		_ = os.Remove(dst)
		return err
	}
	if err := out.Sync(); err != nil {
		_ = out.Close()
		_ = os.Remove(dst)
		return err
	}
	if err := out.Close(); err != nil {
		_ = os.Remove(dst)
		return err
	}
	return os.Remove(src)
}
