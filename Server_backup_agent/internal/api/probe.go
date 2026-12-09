package api

import "time"

// SystemInfo describes the host the agent runs on. Echoed in probe
// responses so the Monitool dashboard can render distro-specific
// install hints and detect "MySQL via XAMPP" style stack badges.
//
// All fields are optional; renderers should tolerate missing values.
type SystemInfo struct {
	OS        string `json:"os"`
	Distro    string `json:"distro,omitempty"`
	DistroVer string `json:"distroVer,omitempty"`
	PkgMgr    string `json:"pkgMgr,omitempty"`
	Stack     string `json:"stack,omitempty"`
	Version   string `json:"version,omitempty"`
	Arch      string `json:"arch,omitempty"`
}

// Probe statuses — keep these in sync with the agent-api docs.
const (
	ProbeStatusOK             = "ok"
	ProbeStatusConfigInvalid  = "config_invalid"
	ProbeStatusTCPUnreachable = "tcp_unreachable"
	ProbeStatusAuthFailed     = "auth_failed"
	ProbeStatusToolMissing    = "tool_missing"
	ProbeStatusToolError      = "tool_error"
	ProbeStatusTimeout        = "timeout"
	ProbeStatusUnsupported    = "unsupported"
)

// EngineProbeResult is one entry in EnginesUpdateResponse.Probes.
// Captures everything Monitool needs to render a per-engine status
// row + tool diagnostics + actionable hints.
type EngineProbeResult struct {
	// Identification — same shape as the EngineConfig that produced it.
	Label  string `json:"label"`
	Engine string `json:"engine"`
	Host   string `json:"host"`
	Port   int    `json:"port"`

	// Outcome.
	OK         bool   `json:"ok"`
	Status     string `json:"status"`
	ErrorCode  string `json:"errorCode,omitempty"`
	Error      string `json:"error,omitempty"`
	Hint       string `json:"hint,omitempty"`
	DurationMs int64  `json:"durationMs"`

	// Tool resolver telemetry.
	ToolResolved      string `json:"toolResolved,omitempty"`
	ToolVersion       string `json:"toolVersion,omitempty"`
	ToolDiscoveredVia string `json:"toolDiscoveredVia,omitempty"`
	ToolPathChanged   bool   `json:"toolPathChanged,omitempty"`
	ToolPreviousPath  string `json:"toolPreviousPath,omitempty"`

	// Server-side detail (filled when status=ok).
	ServerVersion string `json:"serverVersion,omitempty"`
	DBCount       int    `json:"dbCount,omitempty"`
}

// EnginesUpdateRequest is the upgraded payload for
// `POST /api/v1/engines/update`. All fields beyond `Engines` are
// additive — older Monitool builds that send only `{engines:[...]}`
// continue to work and get a fully-probed response back.
type EnginesUpdateRequest struct {
	Engines        []EngineConfig    `json:"engines"`
	ToolPathsHint  map[string]string `json:"tool_paths_hint,omitempty"`
	Probe          *bool             `json:"probe,omitempty"`             // default true
	ProbeTimeoutMs int               `json:"probe_timeout_ms,omitempty"`  // default 5000
	RequestID      string            `json:"request_id,omitempty"`
}

// ProbeRequested returns the effective Probe flag, treating absence as
// true (the default behaviour).
func (r EnginesUpdateRequest) ProbeRequested() bool {
	if r.Probe == nil {
		return true
	}
	return *r.Probe
}

// EnginesUpdateResponse is the upgraded reply for
// `POST /api/v1/engines/update`. Older clients that only check `ok`
// and `count` keep working; newer clients consume the rest.
type EnginesUpdateResponse struct {
	OK     bool `json:"ok"`
	Count  int  `json:"count"`
	Probed bool `json:"probed"`

	Summary  ProbeSummary        `json:"summary"`
	Probes   []EngineProbeResult `json:"probes,omitempty"`
	Warnings []string            `json:"warnings,omitempty"`

	HintAccepted *bool  `json:"hint_accepted,omitempty"`
	HintError    string `json:"hint_error,omitempty"`

	System           SystemInfo `json:"system"`
	AgentVersion     string     `json:"agent_version"`
	RequestID        string     `json:"request_id,omitempty"`
	EnginesUpdatedAt time.Time  `json:"engines_updated_at"`
}

// ProbeSummary aggregates per-engine outcomes.
type ProbeSummary struct {
	Total   int `json:"total"`
	Healthy int `json:"healthy"`
	Failed  int `json:"failed"`
}
