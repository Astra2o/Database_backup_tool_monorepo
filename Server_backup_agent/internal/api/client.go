// Package api provides a typed HTTP client for all Monitool server API
// endpoints called by the agent (push model, Phase A).
//
// Endpoint coverage:
//
//	GET  /api/agent/whoami        — public IP discovery (bootstrap, no auth)
//	POST /api/agent/register      — exchange activation key for tokens
//	POST /api/agent/reconnect     — notify Monitool the agent is back online
//	POST /api/agent/progress      — fine-grained backup progress
//	POST /api/agent/backup-ready  — notify Monitool a zip is staged locally (Phase E)
//	GET  /api/agent/engines       — seed local engines cache
//	POST /api/backups/init        — start chunked upload session
//	POST /api/backups/chunk       — upload a single chunk
//	POST /api/backups/complete    — finalise upload
//	POST /api/backups/fail        — report fatal job failure
//
// The old polling endpoints (`GET /api/agent/jobs`, `POST
// /api/agent/heartbeat`) are intentionally removed — they no longer
// exist on the Monitool side in Phase A.
package api

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"strconv"
	"strings"
	"time"

	agenterrors "server-backup-agent/internal/errors"
)

// Client wraps all HTTP interactions with the Monitool server.
type Client struct {
	baseURL    string
	token      string
	httpClient *http.Client
}

// NewClient creates a new API client for the given Monitool base URL and
// JWT token. Pass an empty token for unauthenticated calls (whoami,
// register).
func NewClient(baseURL, token string) *Client {
	return &Client{
		baseURL: baseURL,
		token:   token,
		httpClient: &http.Client{
			Timeout: 120 * time.Second,
		},
	}
}

// NewUnauthClient is a convenience constructor for bootstrap calls.
func NewUnauthClient(baseURL string) *Client {
	return &Client{
		baseURL: baseURL,
		httpClient: &http.Client{
			Timeout: 30 * time.Second,
		},
	}
}

// SetToken updates the bearer token used on outbound requests. Useful
// right after Register so subsequent calls (reconnect, fetch engines)
// reuse the same client instance.
func (c *Client) SetToken(token string) {
	c.token = token
}

// ── Request / Response Types ─────────────────────────────────────────────────

// WhoamiResponse is the response from GET /api/agent/whoami.
type WhoamiResponse struct {
	IP string `json:"ip"`
}

// RegisterRequest is the payload for POST /api/agent/register.
type RegisterRequest struct {
	ActivationKey   string `json:"activationKey"`
	Hostname        string `json:"hostname"`
	EndpointURL     string `json:"endpointUrl"`
	CertFingerprint string `json:"certFingerprint"`
}

// RegisterResponse is returned by POST /api/agent/register.
type RegisterResponse struct {
	AgentID        string `json:"agentId"`
	AgentToken     string `json:"agentToken"`
	MonitoolSecret string `json:"monitoolSecret"`
}

// ReconnectResponse is returned by POST /api/agent/reconnect.
type ReconnectResponse struct {
	OK          bool `json:"ok"`
	RearmedJobs int  `json:"rearmedJobs"`
}

// ProgressRequest is the payload for POST /api/agent/progress.
type ProgressRequest struct {
	JobID   string `json:"jobId"`
	State   string `json:"state"`
	Percent *int   `json:"percent,omitempty"`
	Current string `json:"current,omitempty"`
	Message string `json:"message,omitempty"`
}

// BackupReadyRequest is the payload for POST /api/agent/backup-ready
// (Phase E). The agent sends this once the local zip has been written
// to its queue dir; Monitool flips the job to `local_ready` and
// queues it for an upload permit.
type BackupReadyRequest struct {
	JobID         string `json:"jobId"`
	SizeBytes     int64  `json:"sizeBytes"`
	Sha256        string `json:"sha256"`
	DBCount       int    `json:"dbCount,omitempty"`
	Partial       bool   `json:"partial,omitempty"`
	PartialReason string `json:"partialReason,omitempty"`
}

// BackupReadyResponse is what Monitool returns on a successful
// backup-ready notification.
type BackupReadyResponse struct {
	OK            bool `json:"ok"`
	QueuePosition int  `json:"queuePosition,omitempty"`
}

// ErrBackupReadyAlreadyPast indicates Monitool returned 409 Conflict
// for /api/agent/backup-ready — the job has moved past local_ready
// (most likely already uploading or completed). Callers should treat
// this as terminal and release the slot without re-trying.
var ErrBackupReadyAlreadyPast = agenterrors.New(
	agenterrors.CodeAPIBackupReady,
	"api.BackupReady",
	"job is not in a state that accepts a backup-ready notification (already uploading or completed)",
	nil,
)

// EngineConfig represents a single database engine from the engines
// snapshot. The JSON shape matches what Monitool serves from
// GET /api/agent/engines and what it pushes through
// POST /api/v1/engines/update.
type EngineConfig struct {
	Engine           string   `json:"engine"`
	Host             string   `json:"host"`
	Port             int      `json:"port"`
	Username         string   `json:"username"`
	Password         string   `json:"password"`
	AuthOptions      *string  `json:"auth_options"`
	IncludeDatabases []string `json:"include_databases"`
	ExcludeDatabases []string `json:"exclude_databases"`
}

// Validate checks that the engine config has every field the dump
// pipeline needs before we hand it to mysqldump / pg_dump / mongodump.
//
// Password is intentionally NOT validated: some setups legitimately
// run without one (local MySQL root with no password, MongoDB without
// `--auth`, Postgres `trust` auth, etc.). The dump/probe helpers are
// responsible for omitting `-p` / `-u` flags when the password is
// empty so the CLI tools don't fall into an interactive prompt.
//
// Returned error is *errors.AgentError with code CodeEngineInvalid so
// callers can attach it to manifest.Failed and report a useful message
// to the dashboard.
func (e EngineConfig) Validate() error {
	const op = "api.EngineConfig.Validate"

	missing := make([]string, 0, 4)
	if strings.TrimSpace(e.Engine) == "" {
		missing = append(missing, "engine")
	}
	if strings.TrimSpace(e.Host) == "" {
		missing = append(missing, "host")
	}
	if e.Port <= 0 || e.Port > 65535 {
		missing = append(missing, "port")
	}
	if strings.TrimSpace(e.Username) == "" {
		missing = append(missing, "username")
	}

	if len(missing) == 0 {
		return nil
	}

	return agenterrors.New(
		agenterrors.CodeEngineInvalid, op,
		fmt.Sprintf("engine config is missing required field(s): %s", strings.Join(missing, ", ")),
		nil,
	)
}

// Label returns a short, log-safe identifier for the engine — never
// includes the password.
func (e EngineConfig) Label() string {
	host := e.Host
	if host == "" {
		host = "<no-host>"
	}
	engine := e.Engine
	if engine == "" {
		engine = "<no-engine>"
	}
	return fmt.Sprintf("%s@%s:%d", engine, host, e.Port)
}

// EnginesResponse is the response from GET /api/agent/engines.
type EnginesResponse struct {
	Engines []EngineConfig `json:"engines"`
}

// ── Backup upload types ─────────────────────────────────────────────────────

type ManifestDatabase struct {
	DB     string `json:"db"`
	Engine string `json:"engine"`
	Size   int64  `json:"size"`
	Tables int    `json:"tables"`
}

type ManifestFailed struct {
	DB     string `json:"db"`
	Engine string `json:"engine"`
	Error  string `json:"error"`
}

type BackupManifest struct {
	Databases []ManifestDatabase `json:"databases"`
	Failed    []ManifestFailed   `json:"failed"`
}

type InitUploadRequest struct {
	JobID       string         `json:"jobId"`
	TotalChunks int            `json:"totalChunks"`
	TotalSize   int64          `json:"totalSize"`
	Sha256      string         `json:"sha256"`
	Manifest    BackupManifest `json:"manifest"`
}

type InitUploadResponse struct {
	UploadID string `json:"uploadId"`
}

type CompleteUploadRequest struct {
	UploadID string         `json:"uploadId"`
	Sha256   string         `json:"sha256"`
	Manifest BackupManifest `json:"manifest"`
}

type CompleteUploadResponse struct {
	BackupID string `json:"backupId"`
	FileName string `json:"fileName"`
	FileSize int64  `json:"fileSize"`
	Sha256   string `json:"sha256"`
	Status   string `json:"status"`
}

type FailReportRequest struct {
	JobID string `json:"jobId"`
	Error string `json:"error"`
}

// ── Bootstrap calls ──────────────────────────────────────────────────────────

// Whoami calls GET /api/agent/whoami (no auth) so the agent can learn
// the public IP Monitool sees on its incoming connection. The returned
// IP is used to fill the host part of `endpointUrl` during registration.
func (c *Client) Whoami(ctx context.Context) (string, error) {
	const op = "api.Whoami"

	resp, body, err := c.doJSON(ctx, "GET", "/api/agent/whoami", nil)
	if err != nil {
		return "", agenterrors.New(agenterrors.CodeAPIWhoami, op, "whoami request failed", err)
	}
	if resp.StatusCode != http.StatusOK {
		return "", agenterrors.NewAPIError(agenterrors.CodeAPIWhoami, op, resp.StatusCode, string(body))
	}

	var out WhoamiResponse
	if err := json.Unmarshal(body, &out); err != nil {
		return "", agenterrors.New(agenterrors.CodeAPIParse, op, "failed to parse whoami response", err)
	}
	if out.IP == "" {
		return "", agenterrors.New(agenterrors.CodeAPIWhoami, op, "whoami returned empty IP", nil)
	}
	return out.IP, nil
}

// Register calls POST /api/agent/register to exchange a one-time
// activation key for the long-lived agentToken (JWT) and the
// monitoolSecret used to authenticate inbound calls from Monitool.
func (c *Client) Register(ctx context.Context, req RegisterRequest) (*RegisterResponse, error) {
	const op = "api.Register"

	body, err := json.Marshal(req)
	if err != nil {
		return nil, agenterrors.New(agenterrors.CodeRegisterFailed, op, "failed to marshal request", err)
	}

	resp, respBody, err := c.doJSON(ctx, "POST", "/api/agent/register", body)
	if err != nil {
		return nil, agenterrors.New(agenterrors.CodeRegisterFailed, op, "registration request failed", err)
	}

	switch resp.StatusCode {
	case http.StatusOK:
		// fall through
	case http.StatusBadRequest:
		return nil, agenterrors.NewAPIError(agenterrors.CodeAPIBadRequest, op, resp.StatusCode, string(respBody))
	case http.StatusUnauthorized:
		return nil, agenterrors.NewAPIError(agenterrors.CodeRegisterInvalid, op, resp.StatusCode, string(respBody))
	default:
		return nil, agenterrors.NewAPIError(agenterrors.CodeAPIResponse, op, resp.StatusCode, string(respBody))
	}

	var result RegisterResponse
	if err := json.Unmarshal(respBody, &result); err != nil {
		return nil, agenterrors.New(agenterrors.CodeAPIParse, op, "failed to parse registration response", err)
	}
	return &result, nil
}

// Reconnect notifies Monitool that the agent's HTTPS server is up after
// a restart / reboot. Monitool uses this to re-arm same-day failed jobs.
func (c *Client) Reconnect(ctx context.Context) (*ReconnectResponse, error) {
	const op = "api.Reconnect"

	resp, body, err := c.doJSON(ctx, "POST", "/api/agent/reconnect", nil)
	if err != nil {
		return nil, agenterrors.New(agenterrors.CodeAPIReconnect, op, "reconnect request failed", err)
	}
	if resp.StatusCode == http.StatusUnauthorized {
		return nil, agenterrors.NewAPIError(agenterrors.CodeAPIAuth, op, resp.StatusCode, string(body))
	}
	if resp.StatusCode != http.StatusOK {
		return nil, agenterrors.NewAPIError(agenterrors.CodeAPIReconnect, op, resp.StatusCode, string(body))
	}

	var out ReconnectResponse
	if err := json.Unmarshal(body, &out); err != nil {
		return nil, agenterrors.New(agenterrors.CodeAPIParse, op, "failed to parse reconnect response", err)
	}
	return &out, nil
}

// ErrEnginesEndpointMissing indicates Monitool returned 404 for the
// engines fetch endpoint — typical during the Phase A → Phase B
// transition before Monitool implements `GET /api/agent/engines`.
// Callers should treat this as a recoverable / informational state.
var ErrEnginesEndpointMissing = agenterrors.New(
	agenterrors.CodeAPINotFound,
	"api.FetchEngines",
	"Monitool does not implement GET /api/agent/engines yet — engines will arrive via POST /api/v1/engines/update push",
	nil,
)

// FetchEngines calls GET /api/agent/engines to seed the local engines
// cache. Called on startup and after reconnect; can also be called as a
// fallback if the cache somehow ends up empty mid-job.
//
// Returns ErrEnginesEndpointMissing if Monitool replies 404 (the
// endpoint hasn't been implemented yet — agent should wait for a push
// via /api/v1/engines/update instead).
func (c *Client) FetchEngines(ctx context.Context) ([]EngineConfig, error) {
	const op = "api.FetchEngines"

	resp, body, err := c.doJSON(ctx, "GET", "/api/agent/engines", nil)
	if err != nil {
		return nil, agenterrors.New(agenterrors.CodeAPIEngines, op, "fetch engines request failed", err)
	}
	if resp.StatusCode == http.StatusNotFound {
		return nil, ErrEnginesEndpointMissing
	}
	if resp.StatusCode == http.StatusUnauthorized {
		return nil, agenterrors.NewAPIError(agenterrors.CodeAPIAuth, op, resp.StatusCode, string(body))
	}
	if resp.StatusCode != http.StatusOK {
		return nil, agenterrors.NewAPIError(agenterrors.CodeAPIEngines, op, resp.StatusCode, string(body))
	}

	// The Monitool side may return either a bare array or an object
	// wrapping the array; try both for forward-compatibility.
	var asArray []EngineConfig
	if err := json.Unmarshal(body, &asArray); err == nil {
		return asArray, nil
	}
	var wrapper EnginesResponse
	if err := json.Unmarshal(body, &wrapper); err != nil {
		return nil, agenterrors.New(agenterrors.CodeAPIParse, op, "failed to parse engines response", err)
	}
	return wrapper.Engines, nil
}

// SendProgress calls POST /api/agent/progress to push a single progress
// update for an in-flight backup job.
func (c *Client) SendProgress(ctx context.Context, req ProgressRequest) error {
	const op = "api.SendProgress"

	body, err := json.Marshal(req)
	if err != nil {
		return agenterrors.New(agenterrors.CodeAPIProgress, op, "failed to marshal progress payload", err)
	}

	resp, respBody, err := c.doJSON(ctx, "POST", "/api/agent/progress", body)
	if err != nil {
		return agenterrors.New(agenterrors.CodeAPIProgress, op, "progress request failed", err)
	}
	if resp.StatusCode == http.StatusUnauthorized {
		return agenterrors.NewAPIError(agenterrors.CodeAPIAuth, op, resp.StatusCode, string(respBody))
	}
	if resp.StatusCode != http.StatusOK {
		return agenterrors.NewAPIError(agenterrors.CodeAPIProgress, op, resp.StatusCode, string(respBody))
	}
	return nil
}

// BackupReady calls POST /api/agent/backup-ready (Phase E) to tell
// Monitool the locally-staged zip is ready and the agent is waiting
// for an upload-now permit.
//
// Returns ErrBackupReadyAlreadyPast when Monitool responds 409 Conflict
// — the job has progressed past local_ready and the agent should
// stop holding the slot.
func (c *Client) BackupReady(ctx context.Context, req BackupReadyRequest) (*BackupReadyResponse, error) {
	const op = "api.BackupReady"

	body, err := json.Marshal(req)
	if err != nil {
		return nil, agenterrors.New(agenterrors.CodeAPIBackupReady, op, "failed to marshal backup-ready payload", err)
	}

	resp, respBody, err := c.doJSON(ctx, "POST", "/api/agent/backup-ready", body)
	if err != nil {
		return nil, agenterrors.New(agenterrors.CodeAPIBackupReady, op, "backup-ready request failed", err)
	}
	switch resp.StatusCode {
	case http.StatusOK:
		// fall through
	case http.StatusConflict:
		return nil, ErrBackupReadyAlreadyPast
	case http.StatusUnauthorized:
		return nil, agenterrors.NewAPIError(agenterrors.CodeAPIAuth, op, resp.StatusCode, string(respBody))
	default:
		return nil, agenterrors.NewAPIError(agenterrors.CodeAPIBackupReady, op, resp.StatusCode, string(respBody))
	}

	var out BackupReadyResponse
	if err := json.Unmarshal(respBody, &out); err != nil {
		// Some Monitool builds may return 200 with an empty body —
		// be lenient so we don't trip over a no-content reply.
		if len(respBody) == 0 {
			return &BackupReadyResponse{OK: true}, nil
		}
		return nil, agenterrors.New(agenterrors.CodeAPIParse, op, "failed to parse backup-ready response", err)
	}
	return &out, nil
}

// ── Backup upload ───────────────────────────────────────────────────────────

func (c *Client) InitUpload(ctx context.Context, req InitUploadRequest) (*InitUploadResponse, error) {
	const op = "api.InitUpload"

	body, err := json.Marshal(req)
	if err != nil {
		return nil, agenterrors.New(agenterrors.CodeUploadInit, op, "failed to marshal init request", err)
	}

	resp, respBody, err := c.doJSON(ctx, "POST", "/api/backups/init", body)
	if err != nil {
		return nil, agenterrors.New(agenterrors.CodeUploadInit, op, "init upload request failed", err)
	}
	if resp.StatusCode != http.StatusOK {
		return nil, agenterrors.NewAPIError(agenterrors.CodeUploadInit, op, resp.StatusCode, string(respBody))
	}

	var result InitUploadResponse
	if err := json.Unmarshal(respBody, &result); err != nil {
		return nil, agenterrors.New(agenterrors.CodeAPIParse, op, "failed to parse init response", err)
	}
	return &result, nil
}

func (c *Client) UploadChunk(ctx context.Context, uploadID string, chunkIndex int, chunkData []byte) error {
	const op = "api.UploadChunk"

	body := &bytes.Buffer{}
	writer := multipart.NewWriter(body)

	if err := writer.WriteField("uploadId", uploadID); err != nil {
		return agenterrors.New(agenterrors.CodeUploadChunk, op, "failed to write uploadId field", err)
	}
	if err := writer.WriteField("chunkIndex", strconv.Itoa(chunkIndex)); err != nil {
		return agenterrors.New(agenterrors.CodeUploadChunk, op, "failed to write chunkIndex field", err)
	}

	part, err := writer.CreateFormFile("chunk", "chunk.part")
	if err != nil {
		return agenterrors.New(agenterrors.CodeUploadChunk, op, "failed to create form file", err)
	}
	if _, err := io.Copy(part, bytes.NewReader(chunkData)); err != nil {
		return agenterrors.New(agenterrors.CodeUploadChunk, op, "failed to write chunk data", err)
	}
	if err := writer.Close(); err != nil {
		return agenterrors.New(agenterrors.CodeUploadChunk, op, "failed to close multipart writer", err)
	}

	url := fmt.Sprintf("%s/api/backups/chunk", c.baseURL)
	req, err := http.NewRequestWithContext(ctx, "POST", url, body)
	if err != nil {
		return agenterrors.New(agenterrors.CodeUploadChunk, op, "failed to create request", err)
	}
	req.Header.Set("Content-Type", writer.FormDataContentType())
	if c.token != "" {
		req.Header.Set("Authorization", "Bearer "+c.token)
	}

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return agenterrors.New(agenterrors.CodeAPIRequest, op, "chunk upload request failed", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		respBody, _ := io.ReadAll(resp.Body)
		return agenterrors.NewAPIError(agenterrors.CodeUploadChunk, op, resp.StatusCode, string(respBody))
	}
	return nil
}

func (c *Client) CompleteUpload(ctx context.Context, req CompleteUploadRequest) (*CompleteUploadResponse, error) {
	const op = "api.CompleteUpload"

	body, err := json.Marshal(req)
	if err != nil {
		return nil, agenterrors.New(agenterrors.CodeUploadComplete, op, "failed to marshal complete request", err)
	}

	resp, respBody, err := c.doJSON(ctx, "POST", "/api/backups/complete", body)
	if err != nil {
		return nil, agenterrors.New(agenterrors.CodeUploadComplete, op, "complete upload request failed", err)
	}
	if resp.StatusCode != http.StatusOK {
		return nil, agenterrors.NewAPIError(agenterrors.CodeUploadComplete, op, resp.StatusCode, string(respBody))
	}

	var result CompleteUploadResponse
	if err := json.Unmarshal(respBody, &result); err != nil {
		return nil, agenterrors.New(agenterrors.CodeAPIParse, op, "failed to parse complete response", err)
	}
	return &result, nil
}

// ReportFailure calls POST /api/backups/fail. Used for fatal failures
// (DB connection error, dump failure, upload failure). Triggers the
// alert email on Monitool's side.
func (c *Client) ReportFailure(ctx context.Context, jobID, errorMsg string) error {
	const op = "api.ReportFailure"

	body, err := json.Marshal(FailReportRequest{
		JobID: jobID,
		Error: errorMsg,
	})
	if err != nil {
		return agenterrors.New(agenterrors.CodeAPIRequest, op, "failed to marshal fail request", err)
	}

	resp, respBody, err := c.doJSON(ctx, "POST", "/api/backups/fail", body)
	if err != nil {
		return agenterrors.New(agenterrors.CodeAPIRequest, op, "fail report request failed", err)
	}
	if resp.StatusCode != http.StatusOK {
		return agenterrors.NewAPIError(agenterrors.CodeAPIResponse, op, resp.StatusCode, string(respBody))
	}
	return nil
}

// ── Internal Helpers ─────────────────────────────────────────────────────────

func (c *Client) doJSON(ctx context.Context, method, path string, body []byte) (*http.Response, []byte, error) {
	url := fmt.Sprintf("%s%s", c.baseURL, path)

	var reqBody io.Reader
	if body != nil {
		reqBody = bytes.NewReader(body)
	}

	req, err := http.NewRequestWithContext(ctx, method, url, reqBody)
	if err != nil {
		return nil, nil, err
	}

	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if c.token != "" {
		req.Header.Set("Authorization", "Bearer "+c.token)
	}

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, nil, err
	}
	defer resp.Body.Close()

	respBody, err := io.ReadAll(resp.Body)
	if err != nil {
		return resp, nil, err
	}
	return resp, respBody, nil
}
