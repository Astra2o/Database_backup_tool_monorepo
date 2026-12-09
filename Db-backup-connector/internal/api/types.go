// Package api is the HTTP + SSE client for Monitool. Every wire shape
// (request / response) lives in types.go; behaviour (auth, retries,
// streaming) lives in client.go and the per-endpoint files.
package api

import "time"

// --- Registration -----------------------------------------------------------

type RegisterRequest struct {
	ActivationKey string `json:"activationKey"`
	MachineName   string `json:"machineName"`
}

type RegisterSettings struct {
	PollIntervalSeconds  int `json:"pollIntervalSeconds"`
	SSEKeepaliveSeconds  int `json:"sseKeepaliveSeconds"`
	ServersCacheTTLHours int `json:"serversCacheTtlHours"`
}

type RegisterResponse struct {
	CollectorID    string           `json:"collectorId"`
	Token          string           `json:"token"`
	TokenExpiresAt string           `json:"tokenExpiresAt"`
	Settings       RegisterSettings `json:"settings"`
}

// --- Poll -------------------------------------------------------------------

type PollSummary struct {
	PendingDownload            int `json:"pendingDownload"`
	CurrentlyDownloading       int `json:"currentlyDownloading"`
	DownloadedToday            int `json:"downloadedToday"`
	FailedToday                int `json:"failedToday"`
	UnderDistributedSystemWide int `json:"underDistributedSystemWide"`
}

type PollResponse struct {
	ServerTime          time.Time   `json:"serverTime"`
	PollIntervalSeconds int         `json:"pollIntervalSeconds"`
	Summary             PollSummary `json:"summary"`
	PendingHash         string      `json:"pendingHash"`
	LastChangeAt        time.Time   `json:"lastChangeAt"`
	HasChanges          bool        `json:"hasChanges"`
}

// --- Pending backups --------------------------------------------------------

type PendingBackup struct {
	BackupID              string    `json:"backupId"`
	ServerID              int       `json:"serverId"`
	ServerName            string    `json:"serverName"`
	ProjectLabel          string    `json:"projectLabel"`
	FileName              string    `json:"fileName"`
	FileSize              int64     `json:"fileSize"`
	SHA256                string    `json:"sha256"`
	CreatedAt             time.Time `json:"createdAt"`
	AgeSeconds            int64     `json:"ageSeconds"`
	DownloadCount         int       `json:"downloadCount"`
	RequiredDownloadCount int       `json:"requiredDownloadCount"`
	LedgerState           string    `json:"ledgerState"`
	Attempts              int       `json:"attempts"`
	Priority              string    `json:"priority"`
}

type PendingResponse struct {
	ServerTime   time.Time       `json:"serverTime"`
	TotalPending int             `json:"totalPending"`
	PendingHash  string          `json:"pendingHash"`
	Backups      []PendingBackup `json:"backups"`
}

// --- Servers ----------------------------------------------------------------

type LastBackup struct {
	BackupID  string    `json:"backupId"`
	CreatedAt time.Time `json:"createdAt"`
	FileSize  int64     `json:"fileSize"`
	Status    string    `json:"status"`
	SHA256    string    `json:"sha256"`
}

type ConnectorClaim struct {
	DownloadedThisBackup  bool       `json:"downloadedThisBackup"`
	DownloadedAt          *time.Time `json:"downloadedAt,omitempty"`
	TotalDownloadsAllTime int        `json:"totalDownloadsAllTime"`
	TotalSizeBytesAllTime int64      `json:"totalSizeBytesAllTime"`
}

type ServerStats struct {
	BackupsLast30Days     int      `json:"backupsLast30Days"`
	SuccessRateLast30Days *float64 `json:"successRateLast30Days,omitempty"`
	AvgSizeBytes          *float64 `json:"avgSizeBytes,omitempty"`
}

type ServerRow struct {
	ServerID                int            `json:"serverId"`
	ServerName              string         `json:"serverName"`
	ProjectLabel            string         `json:"projectLabel"`
	IsActive                bool           `json:"isActive"`
	EngineSummary           string         `json:"engineSummary"`
	RetentionDaysOverride   *int           `json:"retentionDaysOverride"`
	LastBackup              *LastBackup    `json:"lastBackup,omitempty"`
	ThisConnector           ConnectorClaim `json:"thisConnector"`
	Stats                   ServerStats    `json:"stats"`
}

// RetentionPolicy is the connector-level 3-tier retention defaults
// returned by GET /api/collector/servers.
type RetentionPolicy struct {
	DailyDays      int `json:"dailyDays"`
	WeeklySundays  int `json:"weeklySundays"`
	YearlySlots    int `json:"yearlySlots"`
}

type ServersResponse struct {
	ServerTime      time.Time        `json:"serverTime"`
	CacheTTLSeconds int              `json:"cacheTtlSeconds"`
	RetentionPolicy *RetentionPolicy `json:"retentionPolicy,omitempty"`
	Servers         []ServerRow      `json:"servers"`
}

// --- Confirm ----------------------------------------------------------------

type ConfirmRequest struct {
	BackupID           string `json:"backupId"`
	SHA256             string `json:"sha256"`
	BytesDownloaded    int64  `json:"bytesDownloaded"`
	DownloadDurationMs int64  `json:"downloadDurationMs,omitempty"`
}

type ConfirmResponse struct {
	OK                    bool `json:"ok"`
	FullyDistributed      bool `json:"fullyDistributed"`
	DownloadCount         int  `json:"downloadCount"`
	RequiredDownloadCount int  `json:"requiredDownloadCount"`
}

// --- SSE --------------------------------------------------------------------

type SSEBackupReady struct {
	BackupID     string    `json:"backupId"`
	ServerID     int       `json:"serverId"`
	ServerName   string    `json:"serverName"`
	ProjectLabel string    `json:"projectLabel"`
	FileName     string    `json:"fileName"`
	FileSize     int64     `json:"fileSize"`
	SHA256       string    `json:"sha256"`
	Priority     string    `json:"priority"`
	// CreatedAt is the actual backup creation timestamp on the source
	// DB — same value Monitool returns from /api/collector/pending-
	// backups. Required for the connector's tiered retention policy
	// (a backup created Saturday night but received via SSE on Sunday
	// morning must classify as Saturday's backup, not Sunday's).
	//
	// Older Monitool builds may not yet emit this field. In that case
	// the value decodes as the zero Time; the connector copes with the
	// gap via QueueRepo.Upsert's COALESCE on conflict (a future
	// /pending-backups poll fills it in) and the downloader falls back
	// to DownloadedAt with a warning if a row is downloaded before the
	// poll catches up.
	CreatedAt time.Time `json:"createdAt"`
}

type SSEBackupRevoked struct {
	BackupID string `json:"backupId"`
	Reason   string `json:"reason"`
}

type SSEConnected struct {
	CollectorID string    `json:"collectorId"`
	ServerTime  time.Time `json:"serverTime"`
}

// --- Inventory sync ---------------------------------------------------------

type InventoryEntry struct {
	BackupID      string `json:"backupId"`
	ServerID      int    `json:"serverId"`
	FileSizeBytes int64  `json:"fileSizeBytes,omitempty"`
	RetentionTier string `json:"retentionTier,omitempty"`
}

type InventoryRequest struct {
	ReportedAt time.Time        `json:"reportedAt"`
	Entries    []InventoryEntry `json:"entries"`
}

type InventoryResponse struct {
	OK       bool `json:"ok"`
	Accepted int  `json:"accepted"`
	Removed  int  `json:"removed"`
	Skipped  int  `json:"skipped"`
}
