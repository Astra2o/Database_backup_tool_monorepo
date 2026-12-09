// Package errors provides structured, typed error definitions for the backup agent.
// All errors carry an operation name and error code for structured logging and debugging.
package errors

import (
	"fmt"
	"strings"
)

// Error codes used throughout the agent.
const (
	// Configuration errors
	CodeConfigLoad     = "CONFIG_LOAD_FAILED"
	CodeConfigValidate = "CONFIG_VALIDATION_FAILED"
	CodeTokenMissing   = "TOKEN_NOT_FOUND"
	CodeTokenSave      = "TOKEN_SAVE_FAILED"
	CodeSecretMissing  = "MONITOOL_SECRET_NOT_FOUND"
	CodeSecretSave     = "MONITOOL_SECRET_SAVE_FAILED"

	// TLS errors
	CodeTLSGenerate = "TLS_CERT_GENERATE_FAILED"
	CodeTLSLoad     = "TLS_CERT_LOAD_FAILED"
	CodeTLSSave     = "TLS_CERT_SAVE_FAILED"

	// API errors (agent → monitool)
	CodeAPIRequest     = "API_REQUEST_FAILED"
	CodeAPIResponse    = "API_RESPONSE_ERROR"
	CodeAPIAuth        = "API_AUTH_FAILED"
	CodeAPITimeout     = "API_TIMEOUT"
	CodeAPIParse       = "API_PARSE_FAILED"
	CodeAPINotFound    = "API_NOT_FOUND"
	CodeAPIBadRequest  = "API_BAD_REQUEST"
	CodeAPIWhoami      = "API_WHOAMI_FAILED"
	CodeAPIReconnect   = "API_RECONNECT_FAILED"
	CodeAPIProgress    = "API_PROGRESS_FAILED"
	CodeAPIEngines     = "API_ENGINES_FETCH_FAILED"
	CodeAPIBackupReady = "API_BACKUP_READY_FAILED"

	// Registration errors
	CodeRegisterFailed  = "REGISTRATION_FAILED"
	CodeRegisterInput   = "REGISTRATION_INPUT_ERROR"
	CodeRegisterInvalid = "REGISTRATION_INVALID_KEY"

	// HTTPS server errors (monitool → agent)
	CodeServerStart = "AGENT_SERVER_START_FAILED"
	CodeServerStop  = "AGENT_SERVER_STOP_FAILED"
	CodeServerAuth  = "AGENT_SERVER_AUTH_FAILED"

	// Engine cache errors
	CodeEngineCacheLoad  = "ENGINE_CACHE_LOAD_FAILED"
	CodeEngineCacheSave  = "ENGINE_CACHE_SAVE_FAILED"
	CodeEngineCacheEmpty = "ENGINE_CACHE_EMPTY"
	CodeEngineInvalid    = "ENGINE_CONFIG_INVALID"

	// Backup errors
	CodeBackupDump    = "BACKUP_DUMP_FAILED"
	CodeBackupZip     = "BACKUP_ZIP_FAILED"
	CodeBackupHash    = "BACKUP_HASH_FAILED"
	CodeBackupNoData  = "BACKUP_NO_DATA"
	CodeBackupTempDir = "BACKUP_TEMP_DIR_FAILED"
	CodeBackupEngine  = "BACKUP_ENGINE_UNSUPPORTED"
	CodeBackupQueue   = "BACKUP_QUEUE_IO_FAILED"

	// Tool resolver / probe errors (Phase B engine probe)
	CodeBackupToolMissing    = "BACKUP_TOOL_NOT_INSTALLED"
	CodeBackupToolFailed     = "BACKUP_TOOL_EXEC_FAILED"
	CodeBackupAuthFailed     = "BACKUP_AUTH_FAILED"
	CodeBackupConnFailed     = "BACKUP_CONN_FAILED"
	CodeBackupProbeTimeout   = "BACKUP_PROBE_TIMEOUT"
	CodeEnginesUpdateInvalid = "ENGINES_UPDATE_INVALID"

	// Upload errors
	CodeUploadInit     = "UPLOAD_INIT_FAILED"
	CodeUploadChunk    = "UPLOAD_CHUNK_FAILED"
	CodeUploadComplete = "UPLOAD_COMPLETE_FAILED"
	CodeUploadRead     = "UPLOAD_FILE_READ_FAILED"
	CodeUploadRetry    = "UPLOAD_RETRY_EXHAUSTED"

	// Agent lifecycle errors
	CodeAgentStart    = "AGENT_START_FAILED"
	CodeAgentShutdown = "AGENT_SHUTDOWN_ERROR"
	CodeAgentJob      = "AGENT_JOB_FAILED"
	CodeAgentBusy     = "AGENT_BUSY"
)

// AgentError is the base error type for all agent errors.
// It carries a machine-readable Code, a human-readable Op (operation), and a Message.
type AgentError struct {
	Code    string // Machine-readable error code (e.g. "CONFIG_LOAD_FAILED")
	Op      string // Operation that failed (e.g. "config.Load")
	Message string // Human-readable description
	Err     error  // Wrapped underlying error (may be nil)
}

func (e *AgentError) Error() string {
	if e.Err != nil {
		return fmt.Sprintf("[%s] %s: %s: %v", e.Code, e.Op, e.Message, e.Err)
	}
	return fmt.Sprintf("[%s] %s: %s", e.Code, e.Op, e.Message)
}

func (e *AgentError) Unwrap() error {
	return e.Err
}

// New creates a new AgentError.
func New(code, op, message string, err error) *AgentError {
	return &AgentError{
		Code:    code,
		Op:      op,
		Message: message,
		Err:     err,
	}
}

// APIError represents an error returned by the Monitool API.
type APIError struct {
	AgentError
	StatusCode int    // HTTP status code
	Body       string // Raw response body
}

func (e *APIError) Error() string {
	return fmt.Sprintf("[%s] %s: HTTP %d — %s (body: %s)", e.Code, e.Op, e.StatusCode, e.Message, e.Body)
}

// NewAPIError creates an API-specific error. Long HTML / framework error
// pages (e.g. Next.js 404s) are summarised so they don't drown the logs.
func NewAPIError(code, op string, statusCode int, body string) *APIError {
	return &APIError{
		AgentError: AgentError{
			Code:    code,
			Op:      op,
			Message: fmt.Sprintf("server returned status %d", statusCode),
		},
		StatusCode: statusCode,
		Body:       summariseBody(body),
	}
}

// summariseBody collapses giant HTML responses into a short "(HTML, N bytes)"
// label and trims long plain-text bodies to a fixed cap. JSON-looking bodies
// are kept intact (capped) so structured errors remain readable.
func summariseBody(body string) string {
	const maxLen = 256
	trim := strings.TrimSpace(body)
	if trim == "" {
		return ""
	}
	if isLikelyHTML(trim) {
		return fmt.Sprintf("<HTML response, %d bytes>", len(body))
	}
	if len(trim) > maxLen {
		return trim[:maxLen] + fmt.Sprintf("... (truncated, total %d bytes)", len(body))
	}
	return trim
}

func isLikelyHTML(s string) bool {
	if len(s) < 5 {
		return false
	}
	headLen := 64
	if len(s) < headLen {
		headLen = len(s)
	}
	head := strings.ToLower(s[:headLen])
	return strings.HasPrefix(head, "<!doctype html") || strings.HasPrefix(head, "<html")
}

// IsRetryable returns true if the error is likely transient and the operation
// should be retried (5xx server errors, timeouts, network errors).
func IsRetryable(err error) bool {
	if err == nil {
		return false
	}
	if apiErr, ok := err.(*APIError); ok {
		return apiErr.StatusCode >= 500 || apiErr.StatusCode == 429
	}
	if agentErr, ok := err.(*AgentError); ok {
		return agentErr.Code == CodeAPITimeout || agentErr.Code == CodeAPIRequest
	}
	return false
}

// IsFatal returns true if the error is non-recoverable and the agent should
// report failure and move on (e.g. auth failure, bad request).
func IsFatal(err error) bool {
	if err == nil {
		return false
	}
	if apiErr, ok := err.(*APIError); ok {
		return apiErr.StatusCode == 401 || apiErr.StatusCode == 403 || apiErr.StatusCode == 400
	}
	return false
}
