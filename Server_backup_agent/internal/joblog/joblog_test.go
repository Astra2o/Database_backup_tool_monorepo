package joblog

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	agenterrors "server-backup-agent/internal/errors"
)

func newTestStore(t *testing.T) *Store {
	t.Helper()
	s, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	return s
}

func TestMarkRunningCreatesAndIsIdempotent(t *testing.T) {
	s := newTestStore(t)

	if err := s.MarkRunning("job-a"); err != nil {
		t.Fatalf("MarkRunning: %v", err)
	}
	first, err := s.Read("job-a")
	if err != nil {
		t.Fatalf("Read after MarkRunning: %v", err)
	}
	if first.State != StateRunning {
		t.Errorf("state = %q, want %q", first.State, StateRunning)
	}
	if first.CreatedAt.IsZero() || first.UpdatedAt.IsZero() {
		t.Errorf("CreatedAt/UpdatedAt should be set")
	}

	time.Sleep(2 * time.Millisecond)
	if err := s.MarkRunning("job-a"); err != nil {
		t.Fatalf("second MarkRunning: %v", err)
	}
	second, err := s.Read("job-a")
	if err != nil {
		t.Fatalf("Read second: %v", err)
	}
	if !second.CreatedAt.Equal(first.CreatedAt) {
		t.Errorf("CreatedAt should be preserved across MarkRunning calls")
	}
	if !second.UpdatedAt.After(first.UpdatedAt) {
		t.Errorf("UpdatedAt should advance: %v vs %v", second.UpdatedAt, first.UpdatedAt)
	}
}

func TestReadUnknownReturnsErrUnknownJob(t *testing.T) {
	s := newTestStore(t)
	_, err := s.Read("never-existed")
	if !errors.Is(err, ErrUnknownJob) {
		t.Fatalf("expected ErrUnknownJob, got %v", err)
	}
}

func TestMarkLocalReadyStoresManifest(t *testing.T) {
	s := newTestStore(t)
	_ = s.MarkRunning("job-l")

	want := Manifest{
		SizeBytes:     12345,
		Sha256:        "deadbeef",
		DBCount:       3,
		Partial:       true,
		PartialReason: "1 of 4 dbs failed",
	}
	if err := s.MarkLocalReady("job-l", want); err != nil {
		t.Fatalf("MarkLocalReady: %v", err)
	}
	got, err := s.Read("job-l")
	if err != nil {
		t.Fatalf("Read: %v", err)
	}
	if got.State != StateLocalReady {
		t.Errorf("state = %q, want %q", got.State, StateLocalReady)
	}
	if got.Manifest == nil {
		t.Fatalf("Manifest is nil")
	}
	if *got.Manifest != want {
		t.Errorf("Manifest mismatch: got %+v, want %+v", *got.Manifest, want)
	}
}

func TestRecordTransientErrorIncrementsAttemptsForSameEndpoint(t *testing.T) {
	s := newTestStore(t)
	_ = s.MarkRunning("job-t")
	_ = s.MarkLocalReady("job-t", Manifest{SizeBytes: 1, Sha256: "abc"})

	for i := 0; i < 3; i++ {
		if err := s.RecordTransientError("job-t",
			CodeMonitoolUnreachable, "/api/agent/backup-ready", 0,
			"connection refused"); err != nil {
			t.Fatalf("RecordTransientError #%d: %v", i, err)
		}
	}
	rec, err := s.Read("job-t")
	if err != nil {
		t.Fatalf("Read: %v", err)
	}
	if rec.LastError == nil {
		t.Fatalf("LastError nil")
	}
	if rec.LastError.Attempts != 3 {
		t.Errorf("Attempts = %d, want 3", rec.LastError.Attempts)
	}
	if rec.LastError.Fatal {
		t.Errorf("transient should be fatal=false")
	}
	// Switching code resets attempts.
	if err := s.RecordTransientError("job-t",
		CodeMonitoolHTTP4XX, "/api/agent/backup-ready", 404,
		"404 Not Found"); err != nil {
		t.Fatal(err)
	}
	rec, _ = s.Read("job-t")
	if rec.LastError.Attempts != 1 {
		t.Errorf("after code change, Attempts = %d, want 1", rec.LastError.Attempts)
	}
	if rec.LastError.HTTPStatus != 404 {
		t.Errorf("HTTPStatus = %d, want 404", rec.LastError.HTTPStatus)
	}
	// State should still be local_ready — transient errors do not
	// terminate a job.
	if rec.State != StateLocalReady {
		t.Errorf("state = %q, want %q", rec.State, StateLocalReady)
	}
}

func TestRecordTransientErrorOnUnknownJobIsNoOp(t *testing.T) {
	s := newTestStore(t)
	if err := s.RecordTransientError("never-existed",
		CodeMonitoolUnreachable, "/x", 0, "msg"); err != nil {
		t.Errorf("transient on unknown job should silently no-op, got %v", err)
	}
	if _, err := s.Read("never-existed"); !errors.Is(err, ErrUnknownJob) {
		t.Errorf("transient on unknown should not bootstrap a record")
	}
}

func TestClearErrorPreservesFatal(t *testing.T) {
	s := newTestStore(t)
	_ = s.MarkRunning("job-c")
	_ = s.RecordTransientError("job-c", CodeMonitoolUnreachable, "/x", 0, "boom")
	if err := s.ClearError("job-c"); err != nil {
		t.Fatal(err)
	}
	rec, _ := s.Read("job-c")
	if rec.LastError != nil {
		t.Errorf("transient error should be cleared")
	}

	_ = s.MarkErrorFatal("job-c", CodeDumpToolFailed, "mysqldump exit 1")
	if err := s.ClearError("job-c"); err != nil {
		t.Fatal(err)
	}
	rec, _ = s.Read("job-c")
	if rec.LastError == nil || !rec.LastError.Fatal {
		t.Errorf("fatal error must survive ClearError, got %+v", rec.LastError)
	}
}

func TestMarkErrorFatalSetsState(t *testing.T) {
	s := newTestStore(t)
	_ = s.MarkRunning("job-f")
	if err := s.MarkErrorFatal("job-f", CodeDBConnectionFailed, "connection refused"); err != nil {
		t.Fatal(err)
	}
	rec, _ := s.Read("job-f")
	if rec.State != StateErrorFatal {
		t.Errorf("state = %q, want %q", rec.State, StateErrorFatal)
	}
	if rec.LastError == nil || !rec.LastError.Fatal {
		t.Errorf("LastError missing fatal=true")
	}
	if rec.LastError.Code != CodeDBConnectionFailed {
		t.Errorf("code = %q", rec.LastError.Code)
	}
}

func TestInvalidateNonTerminal(t *testing.T) {
	s := newTestStore(t)
	_ = s.MarkRunning("job-running")
	_ = s.MarkRunning("job-local")
	_ = s.MarkLocalReady("job-local", Manifest{Sha256: "x"})
	_ = s.MarkRunning("job-uploading")
	_ = s.MarkLocalReady("job-uploading", Manifest{Sha256: "y"})
	_ = s.MarkUploading("job-uploading")
	_ = s.MarkRunning("job-done")
	_ = s.MarkLocalReady("job-done", Manifest{Sha256: "z"})
	_ = s.MarkUploading("job-done")
	_ = s.MarkDone("job-done")
	_ = s.MarkRunning("job-fatal")
	_ = s.MarkErrorFatal("job-fatal", CodeDumpToolFailed, "x")

	flipped, err := s.InvalidateNonTerminal("agent restart")
	if err != nil {
		t.Fatal(err)
	}
	if flipped != 3 {
		t.Errorf("flipped = %d, want 3", flipped)
	}

	for _, j := range []string{"job-running", "job-local", "job-uploading"} {
		rec, err := s.Read(j)
		if err != nil {
			t.Fatalf("Read %s: %v", j, err)
		}
		if rec.State != StateErrorFatal {
			t.Errorf("%s should be error_fatal, got %q", j, rec.State)
		}
		if rec.LastError == nil || !rec.LastError.Fatal {
			t.Errorf("%s should have fatal LastError", j)
		}
	}
	// Done and pre-existing fatal records must be untouched.
	rec, _ := s.Read("job-done")
	if rec.State != StateDone {
		t.Errorf("job-done flipped to %q", rec.State)
	}
	rec, _ = s.Read("job-fatal")
	if rec.LastError.Message != "x" {
		t.Errorf("pre-existing fatal LastError mutated: %q", rec.LastError.Message)
	}
}

func TestPruneRemovesOldTerminalRecords(t *testing.T) {
	s := newTestStore(t)

	// Seed three records with various states + manually-aged
	// UpdatedAt timestamps.
	type seed struct {
		jobID string
		state State
		age   time.Duration
	}
	seeds := []seed{
		{"old-done", StateDone, 25 * time.Hour},
		{"new-done", StateDone, 1 * time.Hour},
		{"old-fatal", StateErrorFatal, 48 * time.Hour},
		{"old-running", StateRunning, 25 * time.Hour}, // non-terminal — keep
	}

	for _, sd := range seeds {
		rec := &Record{
			JobID:     sd.jobID,
			State:     sd.state,
			CreatedAt: time.Now().UTC().Add(-sd.age),
			UpdatedAt: time.Now().UTC().Add(-sd.age),
		}
		path := filepath.Join(s.Dir(), sd.jobID+".json")
		data, _ := json.MarshalIndent(rec, "", "  ")
		if err := os.WriteFile(path, data, 0640); err != nil {
			t.Fatal(err)
		}
	}

	deleted, err := s.Prune()
	if err != nil {
		t.Fatal(err)
	}
	if deleted != 2 {
		t.Errorf("deleted = %d, want 2", deleted)
	}

	if _, err := s.Read("old-done"); !errors.Is(err, ErrUnknownJob) {
		t.Errorf("old-done should be pruned")
	}
	if _, err := s.Read("old-fatal"); !errors.Is(err, ErrUnknownJob) {
		t.Errorf("old-fatal should be pruned")
	}
	if _, err := s.Read("new-done"); err != nil {
		t.Errorf("new-done should remain: %v", err)
	}
	if _, err := s.Read("old-running"); err != nil {
		t.Errorf("old-running should remain (non-terminal): %v", err)
	}
}

func TestRejectInvalidJobID(t *testing.T) {
	s := newTestStore(t)
	for _, bad := range []string{"", "..", ".", "a/b", `a\b`} {
		if err := s.MarkRunning(bad); err == nil {
			t.Errorf("MarkRunning(%q) must reject", bad)
		}
	}
}

func TestClassifyMonitoolErr(t *testing.T) {
	// Network-like agenterror.
	netErr := agenterrors.New(agenterrors.CodeAPIRequest, "test",
		"backup-ready request failed", errors.New("dial tcp: i/o timeout"))
	code, status, _, ok := ClassifyMonitoolErr(netErr)
	if !ok || code != CodeMonitoolUnreachable || status != 0 {
		t.Errorf("network err: code=%q status=%d ok=%v", code, status, ok)
	}

	// 4xx APIError.
	apiErr := agenterrors.NewAPIError(agenterrors.CodeAPIBackupReady, "test", 404, "Not Found")
	code, status, _, ok = ClassifyMonitoolErr(apiErr)
	if !ok || code != CodeMonitoolHTTP4XX || status != 404 {
		t.Errorf("404: code=%q status=%d ok=%v", code, status, ok)
	}

	// 5xx APIError.
	apiErr5 := agenterrors.NewAPIError(agenterrors.CodeAPIBackupReady, "test", 502, "Bad Gateway")
	code, status, _, ok = ClassifyMonitoolErr(apiErr5)
	if !ok || code != CodeMonitoolHTTP5XX || status != 502 {
		t.Errorf("502: code=%q status=%d ok=%v", code, status, ok)
	}

	if _, _, _, ok := ClassifyMonitoolErr(nil); ok {
		t.Errorf("nil err should classify ok=false")
	}
}

func TestClassifyLocalFatal(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want string
	}{
		{
			"db conn",
			agenterrors.New(agenterrors.CodeBackupConnFailed, "x", "no host", nil),
			CodeDBConnectionFailed,
		},
		{
			"dump tool",
			agenterrors.New(agenterrors.CodeBackupToolFailed, "x", "exit 1", nil),
			CodeDumpToolFailed,
		},
		{
			"zip failure",
			agenterrors.New(agenterrors.CodeBackupZip, "x", "io", nil),
			CodeCompressFailed,
		},
		{
			"hash mismatch",
			agenterrors.New(agenterrors.CodeBackupHash, "x", "boom", nil),
			CodeLocalHashMismatch,
		},
		{
			"disk full sniff",
			agenterrors.New(agenterrors.CodeBackupQueue, "x", "no space left on device", nil),
			CodeDiskFull,
		},
		{
			"unknown",
			errors.New("random unwrapped"),
			CodeDumpToolFailed,
		},
	}
	for _, tc := range cases {
		got := ClassifyLocalFatal(tc.err)
		if got != tc.want {
			t.Errorf("%s: got %q, want %q", tc.name, got, tc.want)
		}
	}
}

func TestRecordRoundTripJSONShape(t *testing.T) {
	// Sanity-check the on-disk JSON contains the keys the API
	// contract promises.
	s := newTestStore(t)
	_ = s.MarkRunning("job-x")
	_ = s.MarkLocalReady("job-x", Manifest{
		SizeBytes: 100, Sha256: "abc", DBCount: 1,
	})
	_ = s.RecordTransientError("job-x",
		CodeMonitoolHTTP4XX, "/api/agent/backup-ready", 404, "404 Not Found")

	path := filepath.Join(s.Dir(), "job-x.json")
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var raw map[string]any
	if err := json.Unmarshal(data, &raw); err != nil {
		t.Fatalf("on-disk JSON not parseable: %v", err)
	}
	for _, key := range []string{"jobId", "state", "createdAt", "updatedAt", "manifest", "lastError"} {
		if _, ok := raw[key]; !ok {
			t.Errorf("missing key %q in on-disk record", key)
		}
	}
}
