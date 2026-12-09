// Package storage owns the SQLite database — schema migrations, open
// connection, and a set of small repositories with focused responsibilities.
// Service code talks to repositories, never to the *sql.DB directly.
package storage

import "time"

// QueueState is the state machine for a single backup in the queue.
type QueueState string

const (
	QueueQueued      QueueState = "queued"
	QueueDownloading QueueState = "downloading"
	QueueVerifying   QueueState = "verifying"
	QueueConfirming  QueueState = "confirming"
	QueueCompleted   QueueState = "completed"
	QueueFailed      QueueState = "failed"
	QueueRevoked     QueueState = "revoked"
)

// Priority mirrors the server-side priority on a per-server basis. The
// connector treats "" the same as "normal".
type Priority string

const (
	PriorityHigh   Priority = "high"
	PriorityNormal Priority = "normal"
	PriorityLow    Priority = "low"
)

// QueueItem is one row of the local queue. It mirrors the data the
// API hands us plus connector-side state.
type QueueItem struct {
	BackupID        string     `json:"backupId"`
	ServerID        int        `json:"serverId"`
	ServerName      string     `json:"serverName"`
	ProjectLabel    string     `json:"projectLabel"`
	FileName        string     `json:"fileName"`
	FileSize        int64      `json:"fileSize"`
	SHA256          string     `json:"sha256"`
	Priority        Priority   `json:"priority"`
	State           QueueState `json:"state"`
	BytesDone       int64      `json:"bytesDone"`
	Attempts        int        `json:"attempts"`
	LastError       string     `json:"lastError"`
	CreatedAtRemote time.Time  `json:"createdAtRemote"`
	EnqueuedAt      time.Time  `json:"enqueuedAt"`
	StartedAt       *time.Time `json:"startedAt,omitempty"`
	CompletedAt     *time.Time `json:"completedAt,omitempty"`
	FilePath        string     `json:"filePath"`
}

// HistoryOutcome describes how a download ended.
type HistoryOutcome string

const (
	OutcomeSuccess     HistoryOutcome = "success"
	OutcomeFailed      HistoryOutcome = "failed"
	OutcomeSHAMismatch HistoryOutcome = "sha_mismatch"
	OutcomeRevoked     HistoryOutcome = "revoked"
)

// HistoryItem records the final outcome of a backup attempt and the
// disk location of the saved file (if any).
//
// BackupCreatedAt is the actual creation timestamp on the source DB
// (mirrored from queue.created_at_remote). The tiered retention
// classifier groups rows by this field — never DownloadedAt — so that
// a backup created Saturday night but downloaded Sunday morning is
// still bucketed as "Saturday's backup".
//
// Tier is a *transient* annotation set by the bindings layer when the
// UI asks for tier-grouped results. It is never read from or written
// to SQLite. Possible values are "daily" | "weekly" | "yearly" |
// "expired" — see internal/services/retention/classify.go for the
// constants. Empty string means "tier not computed for this row".
type HistoryItem struct {
	ID                 int64          `json:"id"`
	BackupID           string         `json:"backupId"`
	ServerID           int            `json:"serverId"`
	ServerName         string         `json:"serverName"`
	FileName           string         `json:"fileName"`
	FileSize           int64          `json:"fileSize"`
	SHA256             string         `json:"sha256"`
	FilePath           string         `json:"filePath"`
	BackupCreatedAt    time.Time      `json:"backupCreatedAt"`
	DownloadedAt       time.Time      `json:"downloadedAt"`
	DurationMs         int64          `json:"durationMs"`
	Outcome            HistoryOutcome `json:"outcome"`
	ErrorMessage       string         `json:"errorMessage"`
	RetentionExpiresAt *time.Time     `json:"retentionExpiresAt,omitempty"`
	PurgedAt           *time.Time     `json:"purgedAt,omitempty"`
	Tier               string         `json:"tier,omitempty"`
}

// CachedServer is one row in `servers_cache`. Payload is whatever the
// /api/collector/servers endpoint returned for this server, stored as
// raw JSON so the UI can render it without a schema migration if the
// API adds fields later.
type CachedServer struct {
	ServerID    int       `json:"serverId"`
	PayloadJSON string    `json:"payloadJson"`
	FetchedAt   time.Time `json:"fetchedAt"`
}

// ServerOverride lets the operator customise retention/priority per
// server. NULL fields mean "inherit the global default".
type ServerOverride struct {
	ServerID         int       `json:"serverId"`
	ServerName       string    `json:"serverName"`
	RetentionDays    *int      `json:"retentionDays,omitempty"`
	PriorityOverride *Priority `json:"priorityOverride,omitempty"`
	Notes            string    `json:"notes"`
	UpdatedAt        time.Time `json:"updatedAt"`
}
