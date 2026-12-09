// Package joblog provides the durable, restart-safe job-log store
// that backs Phase F of the agent ↔ Monitool contract.
//
// The agent persists one record per claimed jobId so Monitool can
// reach in via `GET /api/v1/jobs/{jobId}/status` (see
// docs/agentapireqirement.md §D) and recover when its push-side
// state machine got stuck on a row that's `status='claimed'` because
// every callback the agent attempted (`/api/agent/backup-ready`,
// `/api/agent/progress`, …) failed (Monitool was being redeployed,
// a route was renamed, the network blipped, the URL was rotated,
// etc.). The store is **not** a metric stream — only the latest
// state and lastError survive on disk.
//
// Layout — one JSON file per job, atomically written via
// `<TempBackupDir>/jobs/<jobID>.json.tmp` → `os.Rename`:
//
//	<TempBackupDir>/jobs/<jobID>.json
//
// Retention — `done` and `error_fatal` records are kept for at
// least 24 hours after their last update; everything else lives
// indefinitely (see spec §D — Idempotency / retention). Prune is
// idempotent and can be invoked at startup or on a cadence.
package joblog

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	agenterrors "server-backup-agent/internal/errors"
)

// State enumerates the durable job states tracked by the store.
// Matches the `state` field returned by `GET /api/v1/jobs/{jobId}/status`.
type State string

const (
	// StateRunning — agent is mid-dump or mid-compress. No
	// manifest yet. Monitool's reconcile pull refreshes
	// `progress_updated_at` and waits.
	StateRunning State = "running"

	// StateLocalReady — zip is on local disk; Manifest is
	// populated. Agent is waiting for `POST /api/v1/upload-now`
	// (or for its own retry of `/api/agent/backup-ready` to
	// land). Monitool re-applies the backup-ready transition
	// server-side when it sees this state via reconcile.
	StateLocalReady State = "local_ready"

	// StateUploading — chunk pipeline in flight. Monitool simply
	// refreshes the timestamp and lets `cleanupStaleUploads`
	// own this state.
	StateUploading State = "uploading"

	// StateDone — `/api/backups/complete` returned 2xx. Eligible
	// for retention pruning at +24 h.
	StateDone State = "done"

	// StateErrorFatal — local failure that the agent does NOT
	// plan to retry. Monitool will mark the job `failed` and
	// fire the alert email when it observes this state.
	StateErrorFatal State = "error_fatal"
)

// Error codes used in LastError.Code. Stable strings — Monitool
// branches its state-machine recovery off these. Keep in lock-step
// with docs/agentapireqirement.md §D "Error codes".
const (
	CodeMonitoolUnreachable = "MONITOOL_UNREACHABLE"
	CodeMonitoolHTTP4XX     = "MONITOOL_HTTP_4XX"
	CodeMonitoolHTTP5XX     = "MONITOOL_HTTP_5XX"
	CodeDBConnectionFailed  = "DB_CONNECTION_FAILED"
	CodeDumpToolFailed      = "DUMP_TOOL_FAILED"
	CodeCompressFailed      = "COMPRESS_FAILED"
	CodeDiskFull            = "DISK_FULL"
	CodeLocalHashMismatch   = "LOCAL_HASH_MISMATCH"
)

// Manifest mirrors the manifest envelope embedded inside a status
// reply. Populated from local_ready onwards so Monitool can apply
// the same fields it would have received via `POST /api/agent/backup-ready`.
type Manifest struct {
	SizeBytes     int64  `json:"sizeBytes"`
	Sha256        string `json:"sha256"`
	DBCount       int    `json:"dbCount,omitempty"`
	Partial       bool   `json:"partial,omitempty"`
	PartialReason string `json:"partialReason,omitempty"`
}

// LastError mirrors the lastError envelope on a status reply.
// Present whenever the agent has at least one failed Monitool call
// OR a fatal local failure. Cleared after the next successful call
// to the same endpoint via Store.ClearError.
type LastError struct {
	Code       string    `json:"code"`
	Endpoint   string    `json:"endpoint,omitempty"`
	HTTPStatus int       `json:"httpStatus,omitempty"`
	Message    string    `json:"message"`
	Fatal      bool      `json:"fatal"`
	OccurredAt time.Time `json:"occurredAt"`
	Attempts   int       `json:"attempts"`
}

// Record is one persistent row in the job log. Serialised to JSON
// 1:1, so its on-the-wire shape is also the JSON returned by
// `GET /api/v1/jobs/{jobId}/status`.
type Record struct {
	JobID     string     `json:"jobId"`
	State     State      `json:"state"`
	CreatedAt time.Time  `json:"createdAt"`
	UpdatedAt time.Time  `json:"updatedAt"`
	Manifest  *Manifest  `json:"manifest,omitempty"`
	LastError *LastError `json:"lastError,omitempty"`
}

// jobsSubdir is the on-disk folder under TempBackupDir that holds
// one `<jobID>.json` per tracked job. Re-using TempBackupDir keeps
// operators from having to provision a new path; the queue dir
// already lives next door.
const jobsSubdir = "jobs"

// retentionAfterTerminal sets how long terminal-state records stay
// on disk after their last update. Matches the contract in
// docs/agentapireqirement.md §D (≥ 24 hours).
const retentionAfterTerminal = 24 * time.Hour

// ErrUnknownJob is returned by Read when no record exists for the
// given jobID. Maps directly to the Phase F 404 reply.
var ErrUnknownJob = errors.New("joblog: unknown jobId")

// Store is a thread-safe, on-disk job-log store. One JSON file per
// jobID, with atomic writes via .tmp + rename. Per-jobID locking
// is overkill given how rarely records mutate, so the store
// serializes every read/write through a single mutex.
type Store struct {
	dir string
	mu  sync.Mutex
}

// New constructs a Store rooted at <baseDir>/jobs/. The directory
// is created eagerly with mode 0750 so the agent surfaces disk /
// permission failures at startup rather than mid-job.
func New(baseDir string) (*Store, error) {
	if strings.TrimSpace(baseDir) == "" {
		return nil, errors.New("joblog: baseDir must not be empty")
	}
	dir := filepath.Join(baseDir, jobsSubdir)
	if err := os.MkdirAll(dir, 0750); err != nil {
		return nil, fmt.Errorf("joblog: failed to create %s: %w", dir, err)
	}
	return &Store{dir: dir}, nil
}

// Dir returns the absolute path to the on-disk store. Mostly for
// logging and tests.
func (s *Store) Dir() string { return s.dir }

// recordPath builds the on-disk path for jobID after a minimal
// sanitization pass that prevents path-traversal via `..`/`/` /
// `\`. A misbehaving caller should never be able to write outside
// the store dir.
func (s *Store) recordPath(jobID string) (string, error) {
	id := strings.TrimSpace(jobID)
	if id == "" {
		return "", errors.New("joblog: empty jobID")
	}
	if id == "." || id == ".." || strings.ContainsAny(id, `/\`) {
		return "", fmt.Errorf("joblog: invalid jobID %q", jobID)
	}
	return filepath.Join(s.dir, id+".json"), nil
}

// Read returns the persisted record for jobID, or ErrUnknownJob if
// no record exists. Safe for concurrent callers.
func (s *Store) Read(jobID string) (*Record, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.readLocked(jobID)
}

func (s *Store) readLocked(jobID string) (*Record, error) {
	path, err := s.recordPath(jobID)
	if err != nil {
		return nil, err
	}
	data, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, ErrUnknownJob
		}
		return nil, err
	}
	var rec Record
	if err := json.Unmarshal(data, &rec); err != nil {
		return nil, fmt.Errorf("joblog: parse record %s: %w", jobID, err)
	}
	return &rec, nil
}

// writeLocked atomically persists rec. UpdatedAt is stamped to
// time.Now().UTC() automatically; CreatedAt is preserved as-is.
// Caller MUST hold s.mu.
func (s *Store) writeLocked(rec *Record) error {
	path, err := s.recordPath(rec.JobID)
	if err != nil {
		return err
	}
	rec.UpdatedAt = time.Now().UTC()

	data, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		return err
	}

	tmp, err := os.CreateTemp(s.dir, ".rec-*.json.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := func() { _ = os.Remove(tmpPath) }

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
	if err := os.Rename(tmpPath, path); err != nil {
		cleanup()
		return err
	}
	return nil
}

// MarkRunning creates or refreshes a record in the `running`
// state. Idempotent — re-marking running on an existing record
// preserves CreatedAt and any previous LastError so the dashboard
// keeps the same row.
func (s *Store) MarkRunning(jobID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	rec, err := s.readLocked(jobID)
	if err != nil && !errors.Is(err, ErrUnknownJob) {
		return err
	}
	now := time.Now().UTC()
	if rec == nil {
		rec = &Record{
			JobID:     jobID,
			State:     StateRunning,
			CreatedAt: now,
		}
	} else {
		rec.State = StateRunning
	}
	return s.writeLocked(rec)
}

// MarkLocalReady transitions to local_ready and stores the
// manifest. The agent calls this **before** posting
// `/api/agent/backup-ready` so a Monitool call failure leaves the
// authoritative manifest on disk for Phase F reconciliation.
func (s *Store) MarkLocalReady(jobID string, manifest Manifest) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	rec, err := s.readLocked(jobID)
	if err != nil && !errors.Is(err, ErrUnknownJob) {
		return err
	}
	now := time.Now().UTC()
	if rec == nil {
		rec = &Record{JobID: jobID, CreatedAt: now}
	}
	rec.State = StateLocalReady
	m := manifest
	rec.Manifest = &m
	return s.writeLocked(rec)
}

// MarkUploading transitions the record to `uploading`. The
// manifest from the previous local_ready phase is preserved.
func (s *Store) MarkUploading(jobID string) error {
	return s.transitionState(jobID, StateUploading)
}

// MarkDone transitions the record to `done`. After this point the
// record is eligible for retention pruning at +24 h.
func (s *Store) MarkDone(jobID string) error {
	return s.transitionState(jobID, StateDone)
}

func (s *Store) transitionState(jobID string, state State) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	rec, err := s.readLocked(jobID)
	if err != nil {
		return err
	}
	rec.State = state
	return s.writeLocked(rec)
}

// MarkErrorFatal transitions the record to `error_fatal` and
// records the supplied lastError with fatal=true. Used for true
// local failures (DB connection, dump tool exit, zip failure,
// disk full, hash mismatch) — never for transient Monitool calls.
func (s *Store) MarkErrorFatal(jobID, code, message string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	rec, err := s.readLocked(jobID)
	if err != nil && !errors.Is(err, ErrUnknownJob) {
		return err
	}
	now := time.Now().UTC()
	if rec == nil {
		rec = &Record{JobID: jobID, CreatedAt: now}
	}
	rec.State = StateErrorFatal
	rec.LastError = &LastError{
		Code:       code,
		Message:    truncate(message, 1024),
		Fatal:      true,
		OccurredAt: now,
		Attempts:   1,
	}
	return s.writeLocked(rec)
}

// RecordTransientError appends or replaces lastError with a
// non-fatal Monitool-side error (network glitch, 4xx route
// rename, 5xx). If `endpoint` and `code` match the previous
// LastError, the attempts counter increments — otherwise it
// resets to 1. The record's State is left untouched: transient
// errors do NOT terminate a job.
//
// Does nothing if no record exists yet for jobID (a transient
// error before MarkRunning has nothing to attach itself to).
func (s *Store) RecordTransientError(jobID, code, endpoint string, httpStatus int, message string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	rec, err := s.readLocked(jobID)
	if err != nil {
		// ErrUnknownJob → silent no-op. Other I/O errors are
		// already implausible (we just hold a single mutex on
		// our own dir) but we surface them so callers can log.
		if errors.Is(err, ErrUnknownJob) {
			return nil
		}
		return err
	}
	now := time.Now().UTC()
	attempts := 1
	if rec.LastError != nil &&
		rec.LastError.Endpoint == endpoint &&
		rec.LastError.Code == code {
		attempts = rec.LastError.Attempts + 1
	}
	rec.LastError = &LastError{
		Code:       code,
		Endpoint:   endpoint,
		HTTPStatus: httpStatus,
		Message:    truncate(message, 1024),
		Fatal:      false,
		OccurredAt: now,
		Attempts:   attempts,
	}
	return s.writeLocked(rec)
}

// ClearError drops any non-fatal LastError on the record. Called
// after a successful Monitool call so the dashboard stops showing
// a stale retry counter. Fatal errors are preserved (they're
// terminal — clearing would lie to Monitool's reconcile pull).
func (s *Store) ClearError(jobID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	rec, err := s.readLocked(jobID)
	if err != nil {
		if errors.Is(err, ErrUnknownJob) {
			return nil
		}
		return err
	}
	if rec.LastError == nil || rec.LastError.Fatal {
		return nil
	}
	rec.LastError = nil
	return s.writeLocked(rec)
}

// InvalidateNonTerminal walks the store and flips any record
// whose state is `running`, `local_ready`, or `uploading` into
// `error_fatal`. Called once at agent startup so a process crash
// mid-run never leaves a phantom non-terminal record that would
// cause Phase F reconcile pulls to wait forever.
//
// Returns the number of records invalidated.
func (s *Store) InvalidateNonTerminal(reason string) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	entries, err := os.ReadDir(s.dir)
	if err != nil {
		if os.IsNotExist(err) {
			return 0, nil
		}
		return 0, err
	}

	flipped := 0
	now := time.Now().UTC()
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		jobID := strings.TrimSuffix(e.Name(), ".json")
		rec, err := s.readLocked(jobID)
		if err != nil {
			continue
		}
		switch rec.State {
		case StateRunning, StateLocalReady, StateUploading:
			// fall through
		default:
			continue
		}
		rec.State = StateErrorFatal
		rec.LastError = &LastError{
			Code:       CodeDumpToolFailed,
			Message:    truncate(reason, 1024),
			Fatal:      true,
			OccurredAt: now,
			Attempts:   1,
		}
		if err := s.writeLocked(rec); err == nil {
			flipped++
		}
	}
	return flipped, nil
}

// Prune walks the store and removes records whose State is
// terminal (done / error_fatal) and whose UpdatedAt is older than
// retentionAfterTerminal. Returns the number of records deleted.
// Per-file I/O failures are silently skipped so a single bad file
// doesn't strand the rest.
func (s *Store) Prune() (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	entries, err := os.ReadDir(s.dir)
	if err != nil {
		if os.IsNotExist(err) {
			return 0, nil
		}
		return 0, err
	}

	deleted := 0
	cutoff := time.Now().UTC().Add(-retentionAfterTerminal)

	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		path := filepath.Join(s.dir, e.Name())
		data, readErr := os.ReadFile(path)
		if readErr != nil {
			continue
		}
		var rec Record
		if err := json.Unmarshal(data, &rec); err != nil {
			continue
		}
		if rec.State != StateDone && rec.State != StateErrorFatal {
			continue
		}
		if rec.UpdatedAt.After(cutoff) {
			continue
		}
		if err := os.Remove(path); err == nil {
			deleted++
		}
	}
	return deleted, nil
}

// ── Error classification helpers ──────────────────────────────────────────────

// ClassifyMonitoolErr inspects err returned from any agent →
// Monitool API call and translates it into the Phase F transient
// triple `(code, httpStatus, message)`. Returns ok=false when err
// is nil. Intended to be called by anything that wants to feed
// RecordTransientError without re-implementing the AgentError /
// APIError matching dance.
func ClassifyMonitoolErr(err error) (code string, httpStatus int, message string, ok bool) {
	if err == nil {
		return "", 0, "", false
	}
	var apiErr *agenterrors.APIError
	if errors.As(err, &apiErr) {
		switch {
		case apiErr.StatusCode >= 500:
			return CodeMonitoolHTTP5XX, apiErr.StatusCode, summariseErr(err), true
		case apiErr.StatusCode >= 400:
			return CodeMonitoolHTTP4XX, apiErr.StatusCode, summariseErr(err), true
		}
	}
	// Network / TLS / DNS / wrapped non-API agenterror — treat
	// as unreachable. Phase F maps this to fatal=false so
	// Monitool's reconcile retries on its own cadence.
	return CodeMonitoolUnreachable, 0, summariseErr(err), true
}

// ClassifyLocalFatal classifies a backup pipeline error into the
// matching Phase F fatal code. Returns CodeDumpToolFailed as a
// safe fallback so unknown local failures still classify as fatal
// (the alternative — silent — would leave Monitool waiting on a
// reconcile that never advances).
func ClassifyLocalFatal(err error) string {
	if err == nil {
		return ""
	}
	var ae *agenterrors.AgentError
	if errors.As(err, &ae) {
		switch ae.Code {
		case agenterrors.CodeBackupConnFailed, agenterrors.CodeBackupAuthFailed:
			return CodeDBConnectionFailed
		case agenterrors.CodeBackupDump,
			agenterrors.CodeBackupToolFailed,
			agenterrors.CodeBackupToolMissing,
			agenterrors.CodeBackupNoData,
			agenterrors.CodeBackupEngine,
			agenterrors.CodeEngineCacheEmpty,
			agenterrors.CodeEngineInvalid:
			return CodeDumpToolFailed
		case agenterrors.CodeBackupZip:
			return CodeCompressFailed
		case agenterrors.CodeBackupHash:
			return CodeLocalHashMismatch
		case agenterrors.CodeBackupTempDir, agenterrors.CodeBackupQueue:
			// Could be ENOSPC vs. permission/I-O. Sniff the
			// underlying message for "no space left" — Linux,
			// macOS, and the Go syscall package all surface
			// this exact substring.
			if strings.Contains(strings.ToLower(err.Error()), "no space left") {
				return CodeDiskFull
			}
			return CodeCompressFailed
		}
	}
	return CodeDumpToolFailed
}

// summariseErr returns a short, on-the-wire-safe rendering of
// err.Error() for storage in LastError.Message.
func summariseErr(err error) string {
	if err == nil {
		return ""
	}
	return truncate(err.Error(), 512)
}

// truncate clips s to n bytes, appending "..." when trimmed. Keeps
// the on-disk record (and the Phase F response) bounded so a 500-
// line stack trace can't bloat the JSON.
func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	if n <= 3 {
		return s[:n]
	}
	return s[:n-3] + "..."
}
