// Package server implements the agent's inbound HTTPS API.
//
// Monitool dials this server to:
//
//	POST /api/v1/health             — liveness + backup trigger    (Phase A)
//	POST /api/v1/engines/update     — push engines snapshot        (Phase B stub)
//	POST /api/v1/upload-now         — grant upload permit          (Phase E)
//	GET  /api/v1/jobs/{jobId}/status — Phase F job-state reconcile (Phase F)
//
// The server listens with the self-signed TLS cert that was shared with
// Monitool at registration time. Every endpoint under /api/v1 requires
// `Authorization: Bearer <monitoolSecret>`.
package server

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"server-backup-agent/internal/api"
	"server-backup-agent/internal/backup"
	"server-backup-agent/internal/config"
	"server-backup-agent/internal/enginecache"
	agenterrors "server-backup-agent/internal/errors"
	"server-backup-agent/internal/jobctl"
	"server-backup-agent/internal/joblog"
	"server-backup-agent/internal/logger"
)

// JobStarter is the callback invoked by the /api/v1/health handler when
// it accepts a backup trigger. It must return promptly — the handler
// guarantees a response within 15 seconds, so heavy work happens in a
// goroutine spawned by the implementation.
//
// zipPassword, when non-empty, asks the agent to emit a WinZip-AES-256
// encrypted root archive. Monitool snapshots the password once per
// dispatcher tick and ships it in the trigger body; the agent must
// treat it as ephemeral input — never persisted, never logged.
type JobStarter func(jobID, scheduledFor, zipPassword string)

// UploadStarter is the callback invoked by the /api/v1/upload-now
// handler once it has verified the staged zip is present. Like
// JobStarter, it must spawn its own goroutine — the handler will
// already have returned `{status:"ok"}` to Monitool.
type UploadStarter func(jobID string)

// Options bundles every dependency the server needs.
type Options struct {
	ListenAddr     string // bind interface, e.g. "0.0.0.0"
	ListenPort     int
	CertFile       string // PEM-encoded cert
	KeyFile        string // PEM-encoded key
	MonitoolSecret string // bearer that inbound requests must present
	Version        string // returned in /health responses
	JobCtl         *jobctl.Controller
	StartJob       JobStarter
	StartUpload    UploadStarter
	EngineCache    *enginecache.Cache
	// Config gives the engines/update probe handler access to the
	// agent's tool path cache so successful resolves persist back
	// to disk. Optional — omit in tests; the probe will still run
	// but won't update Config.ToolPaths between requests.
	//
	// Config is also required for the /api/v1/upload-now handler so
	// it can resolve the queue dir under TempBackupDir.
	Config *config.Config
	// JobLog backs the Phase F `GET /api/v1/jobs/{jobId}/status`
	// endpoint. Optional in tests; when nil, the handler replies
	// 503 so misconfigured deployments fail loudly instead of
	// silently returning 404 for every reconciliation pull.
	JobLog *joblog.Store
}

// Server is the running HTTPS service.
type Server struct {
	opts    Options
	httpSrv *http.Server
}

// New constructs a Server but does not yet bind to the network.
func New(opts Options) *Server {
	mux := http.NewServeMux()

	srv := &Server{opts: opts}
	mux.Handle("/api/v1/health", authMiddleware(opts.MonitoolSecret, http.HandlerFunc(srv.handleHealth)))
	mux.Handle("/api/v1/engines/update", authMiddleware(opts.MonitoolSecret, http.HandlerFunc(srv.handleEnginesUpdate)))
	mux.Handle("/api/v1/upload-now", authMiddleware(opts.MonitoolSecret, http.HandlerFunc(srv.handleUploadNow)))
	// Phase F — narrow reconcile pull, sub-tree handler so the
	// path matcher can extract `{jobId}` from the URL itself.
	mux.Handle("/api/v1/jobs/", authMiddleware(opts.MonitoolSecret, http.HandlerFunc(srv.handleJobStatus)))

	srv.httpSrv = &http.Server{
		Addr:              net.JoinHostPort(opts.ListenAddr, strconv.Itoa(opts.ListenPort)),
		Handler:           mux,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       20 * time.Second,
		WriteTimeout:      20 * time.Second,
		IdleTimeout:       60 * time.Second,
		TLSConfig: &tls.Config{
			MinVersion: tls.VersionTLS12,
		},
	}
	return srv
}

// Run starts the HTTPS listener. Blocks until the server stops; returns
// nil on a clean shutdown via Shutdown(), or an error otherwise.
func (s *Server) Run() error {
	const op = "server.Run"

	logger.Info("Agent HTTPS server listening on %s (TLS pinned cert)", s.httpSrv.Addr)

	err := s.httpSrv.ListenAndServeTLS(s.opts.CertFile, s.opts.KeyFile)
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return agenterrors.New(agenterrors.CodeServerStart, op, "https server terminated unexpectedly", err)
}

// Shutdown gracefully stops the server, allowing in-flight requests up
// to `timeout` to complete.
func (s *Server) Shutdown(timeout time.Duration) error {
	const op = "server.Shutdown"
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()

	if err := s.httpSrv.Shutdown(ctx); err != nil {
		return agenterrors.New(agenterrors.CodeServerStop, op, "https server shutdown failed", err)
	}
	return nil
}

// ── handlers ────────────────────────────────────────────────────────────────

type healthRequest struct {
	TakeBackup   bool   `json:"takeBackup"`
	JobID        string `json:"jobId,omitempty"`
	ScheduledFor string `json:"scheduledFor,omitempty"`
	// ZipPassword is the optional WinZip-AES-256 password Monitool
	// snapshots per dispatcher tick. When non-empty, the agent
	// emits an encrypted root zip; when empty/absent, legacy
	// unencrypted output is produced. Never log this field.
	ZipPassword string `json:"zipPassword,omitempty"`
}

type healthResponse struct {
	Status  string `json:"status"`
	Version string `json:"version,omitempty"`
}

// handleHealth services the combined health-check + backup trigger.
//
// Behaviour matrix (see docs/agentapireqirement.md §A):
//
//	takeBackup=false           → {status:"ok"}                  (pure liveness)
//	takeBackup=true,  idle     → {status:"ok"} + spawn job      (background)
//	takeBackup=true,  busy     → {status:"busy"}                (no enqueue)
func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	var req healthRequest
	if r.ContentLength > 0 {
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, fmt.Sprintf("invalid json: %v", err), http.StatusBadRequest)
			return
		}
	}

	// Plain liveness probe — no claim attempt, just echo "ok".
	if !req.TakeBackup {
		writeJSON(w, http.StatusOK, healthResponse{Status: "ok", Version: s.opts.Version})
		return
	}

	if req.JobID == "" {
		http.Error(w, "takeBackup=true requires jobId", http.StatusBadRequest)
		return
	}

	if s.opts.JobCtl == nil || !s.opts.JobCtl.TryClaim(req.JobID) {
		current, _ := currentJobInfo(s.opts.JobCtl)
		logger.Info("Rejecting job %s — agent busy with %s", req.JobID, current)
		writeJSON(w, http.StatusOK, healthResponse{Status: "busy", Version: s.opts.Version})
		return
	}

	// NOTE: never log req.ZipPassword. Monitool ships it in cleartext
	// and we only trace its presence as a boolean.
	logger.Info("Accepted job trigger: %s (scheduledFor=%s, encrypted=%v)",
		req.JobID, req.ScheduledFor, req.ZipPassword != "")
	writeJSON(w, http.StatusOK, healthResponse{Status: "ok", Version: s.opts.Version})

	// Kick off backup AFTER the response is written so the dispatcher
	// always sees a fast reply (well within the 15 s ceiling).
	if s.opts.StartJob != nil {
		go s.opts.StartJob(req.JobID, req.ScheduledFor, req.ZipPassword)
	}
}

type uploadNowRequest struct {
	JobID string `json:"jobId"`
}

type uploadNowResponse struct {
	Status string `json:"status"` // "ok" | "missing"
}

// handleUploadNow services the Phase E upload permit. Monitool calls
// this once it has a free slot in its sliding-window upload-permit
// dispatcher (Loop 6). The agent must reply within 15 seconds and
// run the actual chunk upload in a goroutine.
//
//	jobId present + zip on disk    → {status:"ok"}  + spawn StartUpload
//	jobId present + zip missing    → {status:"missing"}  (no retry)
func (s *Server) handleUploadNow(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	var req uploadNowRequest
	if r.ContentLength != 0 {
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, fmt.Sprintf("invalid json: %v", err), http.StatusBadRequest)
			return
		}
	}
	if strings.TrimSpace(req.JobID) == "" {
		http.Error(w, "jobId is required", http.StatusBadRequest)
		return
	}

	if s.opts.Config == nil || s.opts.Config.TempBackupDir == "" {
		// Misconfigured agent — without TempBackupDir we cannot
		// resolve the queue dir, so the staged zip is effectively
		// unreachable. Tell Monitool to give up on this job.
		logger.Error("Upload-now for job %s: agent has no temp_backup_dir configured", req.JobID)
		writeJSON(w, http.StatusOK, uploadNowResponse{Status: "missing"})
		return
	}

	_, _, err := backup.ReadEntry(s.opts.Config.TempBackupDir, req.JobID)
	if err != nil {
		if os.IsNotExist(err) {
			logger.Warn("Upload-now for job %s: no staged zip on disk — replying 'missing'", req.JobID)
			writeJSON(w, http.StatusOK, uploadNowResponse{Status: "missing"})
			return
		}
		// Genuine I/O failure reading the queue (permissions, corrupt
		// JSON, etc). Treat as missing — Monitool will alert via the
		// stale-reaper cron and the operator can investigate.
		logger.Error("Upload-now for job %s: queue read failed: %v", req.JobID, err)
		writeJSON(w, http.StatusOK, uploadNowResponse{Status: "missing"})
		return
	}

	logger.Info("Upload permit accepted for job %s", req.JobID)
	writeJSON(w, http.StatusOK, uploadNowResponse{Status: "ok"})

	if s.opts.StartUpload != nil {
		go s.opts.StartUpload(req.JobID)
	}
}

// handleJobStatus services the Phase F reconciliation pull
// (`GET /api/v1/jobs/{jobId}/status` — see
// docs/agentapireqirement.md §D). Monitool reaches in here every 5
// minutes for jobs whose row in `backup_jobs` is still `claimed`
// because every callback the agent attempted (`/api/agent/backup-ready`
// in particular) failed — typically because Monitool was being
// redeployed, a route was renamed, or the URL was rotated. The
// handler answers from the durable on-disk job log so a process
// restart between dump and Monitool's reconcile tick still produces
// a deterministic answer.
//
//	200 OK + record body         → Monitool re-applies the state machine
//	404 Not Found                → no record exists; Monitool fails the row + alerts
//	503 Service Unavailable      → agent is misconfigured (no JobLog wired)
//	405 Method Not Allowed       → only GET is accepted
func (s *Server) handleJobStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if s.opts.JobLog == nil {
		// A nil JobLog usually means the agent is running an old
		// build. Reply 503 instead of 404 so Monitool's reconcile
		// loop can distinguish "this binary doesn't speak Phase F"
		// from "this jobId is unknown".
		http.Error(w, "job log not configured on this agent", http.StatusServiceUnavailable)
		return
	}

	jobID, ok := parseJobsStatusPath(r.URL.Path)
	if !ok {
		http.NotFound(w, r)
		return
	}

	rec, err := s.opts.JobLog.Read(jobID)
	if err != nil {
		if errors.Is(err, joblog.ErrUnknownJob) {
			writeJSON(w, http.StatusNotFound, map[string]string{
				"error": "Unknown jobId",
			})
			return
		}
		logger.Error("Job-status read failed for %s: %v", jobID, err)
		http.Error(w, "failed to read job record", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, rec)
}

// parseJobsStatusPath extracts the {jobId} segment from a URL path
// of the exact shape `/api/v1/jobs/<jobId>/status`. Returns ok=false
// for anything else (extra path segments, missing /status suffix,
// trailing slashes) so the handler 404s rather than papering over
// a malformed Monitool client.
func parseJobsStatusPath(p string) (string, bool) {
	const prefix = "/api/v1/jobs/"
	if !strings.HasPrefix(p, prefix) {
		return "", false
	}
	rest := strings.TrimPrefix(p, prefix)
	parts := strings.Split(rest, "/")
	if len(parts) != 2 || parts[1] != "status" {
		return "", false
	}
	if strings.TrimSpace(parts[0]) == "" {
		return "", false
	}
	return parts[0], true
}

// maxConcurrentProbes caps fan-out so a server with 20 engines can't
// open 20 simultaneous DB sockets / spawn 20 mysql.exe processes.
const maxConcurrentProbes = 4

// totalProbeBudget bounds the cumulative wall time of all per-engine
// probes. Set just under the http.Server WriteTimeout to leave room
// for response serialisation.
const totalProbeBudget = 15 * time.Second

// handleEnginesUpdate atomically replaces the local engines cache and
// (by default) probes each engine in parallel for connectivity, auth,
// and dump-tool availability. The probe pipeline is layered on top of
// the existing replace-cache contract so older Monitool builds that
// only read `ok` and `count` continue to work.
//
// See docs/engine-config-flow.md for the full request/response shape
// and the layered tool resolver behaviour.
func (s *Server) handleEnginesUpdate(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if s.opts.EngineCache == nil {
		http.Error(w, "engines cache not configured", http.StatusInternalServerError)
		return
	}

	var req api.EnginesUpdateRequest
	if r.ContentLength != 0 {
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, fmt.Sprintf("invalid json: %v", err), http.StatusBadRequest)
			return
		}
	}

	// ── 1. Replace cache atomically ──────────────────────────────────────
	if err := s.opts.EngineCache.Replace(req.Engines); err != nil {
		logger.Error("Engines update: cache replace failed: %v", err)
		http.Error(w, "failed to persist engines cache", http.StatusInternalServerError)
		return
	}
	updatedAt := time.Now().UTC()
	logger.Info("Engines cache updated via push: %d engines (probe=%v, hints=%d)",
		len(req.Engines), req.ProbeRequested(), len(req.ToolPathsHint))

	// ── 2. Build the response shell ──────────────────────────────────────
	resp := api.EnginesUpdateResponse{
		OK:               true,
		Count:            len(req.Engines),
		System:           backup.DetectSystem(),
		AgentVersion:     s.opts.Version,
		RequestID:        req.RequestID,
		EnginesUpdatedAt: updatedAt,
		Summary:          api.ProbeSummary{Total: len(req.Engines)},
	}

	// ── 3. Legacy "no probe" fast path ───────────────────────────────────
	if !req.ProbeRequested() {
		resp.Probed = false
		writeJSON(w, http.StatusOK, resp)
		return
	}

	// ── 4. Probe every engine in parallel ────────────────────────────────
	probeTimeout := time.Duration(req.ProbeTimeoutMs) * time.Millisecond
	if probeTimeout <= 0 {
		probeTimeout = backup.DefaultProbeTimeout
	}
	totalCtx, cancel := context.WithTimeout(r.Context(), totalProbeBudget)
	defer cancel()

	probes := s.runEngineProbes(totalCtx, req, probeTimeout)

	// ── 5. Aggregate summary, warnings, hint flags ───────────────────────
	resp.Probes = probes
	resp.Probed = true
	for _, p := range probes {
		if p.OK {
			resp.Summary.Healthy++
		} else {
			resp.Summary.Failed++
		}
	}

	resp.Warnings = buildWarnings(req, probes)

	if len(req.ToolPathsHint) > 0 {
		hintAccepted := hintWasAdopted(req, probes)
		resp.HintAccepted = &hintAccepted
		if !hintAccepted {
			resp.HintError = describeRejectedHints(req, probes)
		}
	}

	writeJSON(w, http.StatusOK, resp)
}

// runEngineProbes fan-outs ProbeEngine across goroutines with a
// concurrency cap and a per-engine deadline. Result order matches
// req.Engines so callers can correlate by index.
func (s *Server) runEngineProbes(ctx context.Context, req api.EnginesUpdateRequest, perEngineTimeout time.Duration) []api.EngineProbeResult {
	probes := make([]api.EngineProbeResult, len(req.Engines))
	if len(req.Engines) == 0 {
		return probes
	}

	sys := backup.DetectSystem()
	sem := make(chan struct{}, maxConcurrentProbes)
	var wg sync.WaitGroup

	for i, eng := range req.Engines {
		i, eng := i, eng
		wg.Add(1)
		sem <- struct{}{}
		go func() {
			defer wg.Done()
			defer func() { <-sem }()

			engCtx, engCancel := context.WithTimeout(ctx, perEngineTimeout)
			defer engCancel()

			hint := req.ToolPathsHint[backup.EngineGroup(eng.Engine)]
			probes[i] = backup.ProbeEngine(engCtx, eng, s.opts.Config, hint, sys)
		}()
	}
	wg.Wait()
	return probes
}

// buildWarnings collects human-readable advisory strings about
// resolver fallbacks. These never indicate a hard failure (those go
// into Probes[].Status / .Error) but operators should know about
// them so they can keep the dashboard tidy.
func buildWarnings(req api.EnginesUpdateRequest, probes []api.EngineProbeResult) []string {
	var warnings []string

	for _, p := range probes {
		if p.ToolPathChanged && p.ToolPreviousPath != "" && p.ToolResolved != "" {
			newDir := filepath.Dir(p.ToolResolved)
			warnings = append(warnings, fmt.Sprintf(
				"Previously saved %s tool path %q no longer worked; agent rediscovered at %q (via %s) and updated config.",
				p.Engine, p.ToolPreviousPath, newDir, p.ToolDiscoveredVia,
			))
		}
	}

	for group, hintDir := range req.ToolPathsHint {
		if hintWasAdoptedFor(group, probes) {
			continue
		}
		if !groupReachedResolver(group, probes) {
			// Resolver never ran for this group (every probe in
			// the group failed at validate / TCP / timeout
			// stage). Don't claim the hint failed — it wasn't
			// even tried. Operator should fix the config-level
			// failures first and re-push.
			continue
		}
		// Find the first probe in this group to surface what we
		// fell back to (so the warning is concrete).
		fallback := ""
		for _, p := range probes {
			if backup.EngineGroup(p.Engine) != group || p.ToolResolved == "" {
				continue
			}
			fallback = filepath.Dir(p.ToolResolved)
			break
		}
		if fallback != "" {
			warnings = append(warnings, fmt.Sprintf(
				"Hint path %q for %s did not work; agent fell back to %q and saved it for future runs.",
				hintDir, group, fallback,
			))
		} else {
			warnings = append(warnings, fmt.Sprintf(
				"Hint path %q for %s did not work; tool could not be located on this host.",
				hintDir, group,
			))
		}
	}

	return warnings
}

// hintWasAdopted reports whether at least one hint in the request
// resulted in a probe that resolved via the monitool tier. Hints for
// groups that never reached the resolver (because all their probes
// short-circuited earlier) are treated as "not yet evaluated" and
// don't flip hint_accepted to false.
func hintWasAdopted(req api.EnginesUpdateRequest, probes []api.EngineProbeResult) bool {
	anyTested := false
	for group := range req.ToolPathsHint {
		if !groupReachedResolver(group, probes) {
			continue
		}
		anyTested = true
		if hintWasAdoptedFor(group, probes) {
			return true
		}
	}
	if !anyTested {
		// Avoid lying — the hint was never tested. Caller will
		// retry on the next config push when configs are valid.
		return true
	}
	return false
}

func hintWasAdoptedFor(group string, probes []api.EngineProbeResult) bool {
	for _, p := range probes {
		if backup.EngineGroup(p.Engine) == group && p.ToolDiscoveredVia == backup.ViaMonitool {
			return true
		}
	}
	return false
}

// groupReachedResolver reports whether the resolver actually ran for
// at least one probe in this group (i.e. ToolResolved was set, OR
// status==tool_missing because the resolver explicitly returned
// that). False if all probes in the group failed earlier.
func groupReachedResolver(group string, probes []api.EngineProbeResult) bool {
	for _, p := range probes {
		if backup.EngineGroup(p.Engine) != group {
			continue
		}
		if p.ToolResolved != "" || p.Status == api.ProbeStatusToolMissing {
			return true
		}
	}
	return false
}

func describeRejectedHints(req api.EnginesUpdateRequest, probes []api.EngineProbeResult) string {
	var parts []string
	for group, dir := range req.ToolPathsHint {
		if hintWasAdoptedFor(group, probes) {
			continue
		}
		if !groupReachedResolver(group, probes) {
			continue
		}
		parts = append(parts, fmt.Sprintf("%s=%q", group, dir))
	}
	if len(parts) == 0 {
		return ""
	}
	return "rejected hints: " + strings.Join(parts, ", ")
}

func writeJSON(w http.ResponseWriter, status int, payload interface{}) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func currentJobInfo(c *jobctl.Controller) (string, time.Time) {
	if c == nil {
		return "", time.Time{}
	}
	return c.Current()
}
