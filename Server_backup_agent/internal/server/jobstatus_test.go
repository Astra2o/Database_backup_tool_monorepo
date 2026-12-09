package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"server-backup-agent/internal/joblog"
)

func TestParseJobsStatusPath(t *testing.T) {
	cases := []struct {
		in        string
		wantJob   string
		wantOK    bool
		wantTitle string
	}{
		{"/api/v1/jobs/abc/status", "abc", true, "happy path"},
		{"/api/v1/jobs/550e8400-e29b-41d4-a716-446655440000/status",
			"550e8400-e29b-41d4-a716-446655440000", true, "uuid"},
		{"/api/v1/jobs//status", "", false, "empty job"},
		{"/api/v1/jobs/abc", "", false, "no /status suffix"},
		{"/api/v1/jobs/abc/", "", false, "trailing slash"},
		{"/api/v1/jobs/abc/status/", "", false, "extra slash"},
		{"/api/v1/jobs/abc/status/extra", "", false, "extra segment"},
		{"/api/v1/jobs/", "", false, "no job"},
		{"/api/v1/something-else", "", false, "not jobs prefix"},
	}
	for _, tc := range cases {
		gotJob, gotOK := parseJobsStatusPath(tc.in)
		if gotOK != tc.wantOK || gotJob != tc.wantJob {
			t.Errorf("%q (%s): got (%q, %v), want (%q, %v)",
				tc.in, tc.wantTitle, gotJob, gotOK, tc.wantJob, tc.wantOK)
		}
	}
}

func TestHandleJobStatusKnownJob(t *testing.T) {
	store, err := joblog.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := store.MarkRunning("job-known"); err != nil {
		t.Fatal(err)
	}
	if err := store.MarkLocalReady("job-known", joblog.Manifest{
		SizeBytes: 524288000,
		Sha256:    "9b74c9897bac770ffc029102a200c5de8bcf85d39c5b58af96abdd7e8b67fbe5",
		DBCount:   12,
	}); err != nil {
		t.Fatal(err)
	}
	if err := store.RecordTransientError("job-known",
		joblog.CodeMonitoolHTTP4XX, "/api/agent/backup-ready", 404,
		"404 Not Found"); err != nil {
		t.Fatal(err)
	}

	srv := New(Options{
		MonitoolSecret: "test-secret",
		JobLog:         store,
	})

	req := httptest.NewRequest(http.MethodGet, "/api/v1/jobs/job-known/status", nil)
	req.Header.Set("Authorization", "Bearer test-secret")
	rr := httptest.NewRecorder()
	srv.httpSrv.Handler.ServeHTTP(rr, req)

	if rr.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", rr.Code, rr.Body.String())
	}

	var got map[string]any
	if err := json.Unmarshal(rr.Body.Bytes(), &got); err != nil {
		t.Fatalf("response not JSON: %v; body=%s", err, rr.Body.String())
	}
	if got["jobId"] != "job-known" {
		t.Errorf("jobId = %v", got["jobId"])
	}
	if got["state"] != "local_ready" {
		t.Errorf("state = %v", got["state"])
	}
	manifest, ok := got["manifest"].(map[string]any)
	if !ok {
		t.Fatalf("manifest missing or wrong type: %v", got["manifest"])
	}
	if manifest["sha256"] != "9b74c9897bac770ffc029102a200c5de8bcf85d39c5b58af96abdd7e8b67fbe5" {
		t.Errorf("sha256 = %v", manifest["sha256"])
	}
	lastError, ok := got["lastError"].(map[string]any)
	if !ok {
		t.Fatalf("lastError missing or wrong type: %v", got["lastError"])
	}
	if lastError["code"] != "MONITOOL_HTTP_4XX" {
		t.Errorf("lastError.code = %v", lastError["code"])
	}
	if lastError["fatal"] != false {
		t.Errorf("lastError.fatal = %v, want false", lastError["fatal"])
	}
}

func TestHandleJobStatusUnknownJobReturns404(t *testing.T) {
	store, err := joblog.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	srv := New(Options{
		MonitoolSecret: "secret",
		JobLog:         store,
	})

	req := httptest.NewRequest(http.MethodGet, "/api/v1/jobs/no-such-job/status", nil)
	req.Header.Set("Authorization", "Bearer secret")
	rr := httptest.NewRecorder()
	srv.httpSrv.Handler.ServeHTTP(rr, req)

	if rr.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404; body=%s", rr.Code, rr.Body.String())
	}
	if !strings.Contains(rr.Body.String(), "Unknown jobId") {
		t.Errorf("expected 'Unknown jobId' in body, got %q", rr.Body.String())
	}
}

func TestHandleJobStatusRequiresAuth(t *testing.T) {
	store, err := joblog.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	srv := New(Options{
		MonitoolSecret: "secret",
		JobLog:         store,
	})

	req := httptest.NewRequest(http.MethodGet, "/api/v1/jobs/foo/status", nil)
	rr := httptest.NewRecorder()
	srv.httpSrv.Handler.ServeHTTP(rr, req)
	if rr.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", rr.Code)
	}

	req = httptest.NewRequest(http.MethodGet, "/api/v1/jobs/foo/status", nil)
	req.Header.Set("Authorization", "Bearer wrong")
	rr = httptest.NewRecorder()
	srv.httpSrv.Handler.ServeHTTP(rr, req)
	if rr.Code != http.StatusUnauthorized {
		t.Fatalf("with wrong secret, status = %d, want 401", rr.Code)
	}
}

func TestHandleJobStatusRejectsNonGet(t *testing.T) {
	store, _ := joblog.New(t.TempDir())
	srv := New(Options{MonitoolSecret: "secret", JobLog: store})

	req := httptest.NewRequest(http.MethodPost, "/api/v1/jobs/foo/status", nil)
	req.Header.Set("Authorization", "Bearer secret")
	rr := httptest.NewRecorder()
	srv.httpSrv.Handler.ServeHTTP(rr, req)
	if rr.Code != http.StatusMethodNotAllowed {
		t.Errorf("POST should be rejected, got %d", rr.Code)
	}
}

func TestHandleJobStatusNoStoreConfigured503(t *testing.T) {
	srv := New(Options{MonitoolSecret: "secret"})
	req := httptest.NewRequest(http.MethodGet, "/api/v1/jobs/foo/status", nil)
	req.Header.Set("Authorization", "Bearer secret")
	rr := httptest.NewRecorder()
	srv.httpSrv.Handler.ServeHTTP(rr, req)
	if rr.Code != http.StatusServiceUnavailable {
		t.Errorf("nil JobLog should produce 503, got %d", rr.Code)
	}
}
