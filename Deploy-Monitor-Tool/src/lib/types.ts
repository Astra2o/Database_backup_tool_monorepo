import { RowDataPacket } from "mysql2";

export interface UserRow extends RowDataPacket {
  id: number;
  name: string;
  email: string;
  password: string;
  role: "admin" | "manager";
  is_active: boolean;
  created_at: Date;
  created_by: number | null;
}

export interface GodaddyAccountRow extends RowDataPacket {
  id: number;
  account_name: string;
  email: string;
  created_at: Date;
  created_by: number;
  creator_name?: string;
}

export interface ServiceRow extends RowDataPacket {
  id: number;
  origin: "reseller_club" | "godaddy";
  godaddy_account_id: number | null;
  service_type: string;
  name: string;
  creation_date: Date | null;
  expiry_date: Date | null;
  deletion_date: Date | null;
  customer_id: string | null;
  order_id: string | null;
  status: "active" | "inactive" | "suspended" | "pending_delete" | "expired";
  created_by: number;
  created_at: Date;
  updated_at: Date;
  created_by_name?: string;
  godaddy_account_name?: string;
}

export interface ServiceHistoryRow extends RowDataPacket {
  id: number;
  service_id: number;
  edited_by: number;
  field_changed: string;
  old_value: string | null;
  new_value: string | null;
  note: string | null;
  created_at: Date;
  editor_name?: string;
}

export interface NotificationRow extends RowDataPacket {
  id: number;
  service_id: number;
  type: "expiry_warning" | "expired";
  message: string;
  is_read: boolean;
  email_sent: boolean;
  created_at: Date;
  service_name?: string;
  service_type?: string;
}

export interface SettingRow extends RowDataPacket {
  id: number;
  setting_key: string;
  value: string;
  updated_by: number | null;
  updated_at: Date;
}

export interface MonitoredSiteRow extends RowDataPacket {
  id: number;
  url: string;
  keyword: string;
  status: "active" | "paused";
  is_down: boolean;
  consecutive_failures: number;
  consecutive_successes: number;
  last_checked: Date | null;
  last_response_time: number | null;
  created_by: number;
  created_at: Date;
  updated_at: Date;
  created_by_name?: string;
}

export interface MonitorEmailRow extends RowDataPacket {
  id: number;
  email: string;
  created_at: Date;
}

export interface MonitorAlertRow extends RowDataPacket {
  id: number;
  site_id: number;
  type: "down" | "recovery";
  message: string;
  email_sent: boolean;
  created_at: Date;
  site_url?: string;
}

// ─── Backup Monitoring Types ──────────────────────────────────────

export interface CollectorRow extends RowDataPacket {
  id: number;
  collector_id: string;
  machine_name: string;
  activation_key_hash: string | null;
  token_hash: string | null;
  priority: number;
  is_active: boolean;
  last_heartbeat_at: Date | null;
  /**
   * Connector Phase 1 diagnostic — `sse` | `polling` | `both`.
   * When `sse`, `last_heartbeat_at` is maintained by the open SSE
   * stream (connect + 30s keepalive) and cleared on disconnect.
   * `both` / `polling` rely on authenticated API calls for liveness.
   * The dispatcher uses `last_heartbeat_at` regardless of mode.
   */
  connection_mode: "sse" | "polling" | "both";
  /** Most recent successful SSE handshake (UTC). NULL = never connected over SSE. */
  last_sse_connected_at: Date | null;
  /** Last successful `POST /api/collector/inventory` sync (UTC). */
  inventory_reported_at: Date | null;
  /** Daily tier — keep all backups from the last N days (1–30, default 7). */
  retention_daily_days: number;
  /** Weekly tier — keep N past Sunday snapshots (4, 8, or 12). */
  retention_weekly_sundays: number;
  /** Yearly tier — anchor slots across 12 months (12, 24, or 36). */
  retention_yearly_slots: number;
  /** First cron observation of primary connector offline (UTC). */
  offline_since: Date | null;
  /** Highest offline-minute threshold (10/30/60) already emailed this outage. */
  offline_alert_level: number;
  deleted_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface AgentRow extends RowDataPacket {
  id: number;
  agent_id: string;
  hostname: string;
  activation_key_hash: string | null;
  token_hash: string | null;
  is_active: boolean;
  last_seen_at: Date | null;
  /** Public HTTPS URL where this agent's HTTP server listens, e.g. `https://1.2.3.4:8443`. */
  endpoint_url: string | null;
  /** SHA-256 fingerprint (hex, uppercase, no colons) of the agent's self-signed TLS cert. */
  cert_fingerprint: string | null;
  /** AES-256-GCM ciphertext of the bearer secret Monitool sends to the agent. */
  monitool_secret_encrypted: string | null;
  /**
   * AES-256-GCM ciphertext of the activation key plaintext so admins can
   * re-copy it from the Pending tab. Set on key generation, cleared on
   * successful registration (alongside `activation_key_hash`).
   */
  activation_key_encrypted: string | null;
  /** Admin who generated the activation key (used as the auto-created server's `created_by`). */
  created_by_user_id: number | null;
  /**
   * Archive marker (soft-delete). NULL = live agent. Non-null = archived
   * — filtered out of dispatch/scheduling but the row + its historical
   * backup_jobs / backups stay so the connector can still pull any
   * undownloaded files.
   */
  deleted_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface ServerRow extends RowDataPacket {
  id: number;
  server_name: string;
  agent_id: number | null;
  project_label: string | null;
  retention_type: "use_global" | "forever" | "keep_last_n" | "older_than_days";
  retention_value: number | null;
  /** Override connector daily retention (days). NULL = inherit connector default. */
  retention_days: number | null;
  is_active: boolean;
  created_by: number;
  deleted_at: Date | null;
  created_at: Date;
  updated_at: Date;
  agent_hostname?: string;
  agent_last_seen?: Date | null;
  agent_token_hash?: string | null;
  created_by_name?: string;
}

/**
 * Host system descriptor reported by the agent on every engines push.
 * Mirrors the `system` block in `POST /api/v1/engines/update`'s
 * response (see `docs/db-backup/agentenginsideapi.md` §3.5). Stored
 * verbatim under `ServerEngineMeta.system` so the dashboard can drive
 * platform-specific install hints.
 */
export interface AgentSystemInfo {
  /** `linux` | `windows` | `darwin` (Go `runtime.GOOS`). */
  os: string;
  /** `almalinux`, `ubuntu`, `debian`, … or `""` on Windows / macOS. */
  distro: string;
  /** `9.3`, `22.04`, … (`/etc/os-release` → `VERSION_ID`). */
  distroVer: string;
  /** `apt` | `dnf` | `pacman` | `brew` | `""`. */
  pkgMgr: string;
  /** `xampp` | `wamp` | `laragon` | `mamp` | `lampp` | `""`. */
  stack: string;
  /** OS pretty name, e.g. `"AlmaLinux 9.3 (Shamrock Pampas Cat)"`. */
  version: string;
  /** Go `runtime.GOARCH` — `amd64` | `arm64` | `386` | … */
  arch: string;
}

/**
 * Agent-reported metadata for a single engine. Populated from the
 * `probes[]` entry the agent returns on `POST /api/v1/engines/update`
 * (see `docs/db-backup/agentenginsideapi.md` §3.4 + §10). Stored on
 * `server_engines.meta` keyed by `(server_id, engine)` so the
 * dashboard can render live status, server / tool versions, and
 * remediation hints without having to re-probe.
 *
 * `[key: string]: unknown` is kept for forward-compat — newer agent
 * releases may add fields that older Monitool versions don't know
 * about yet.
 */
export interface ServerEngineMeta {
  /** Engine version string, e.g. `"MySQL 8.0.32"`, `"PostgreSQL 16.2"`. */
  serverVersion?: string | null;
  /** Number of non-system databases visible to the configured user. */
  dbCount?: number | null;
  /** Absolute path to the resolved CLI tool (`mysql.exe` / `psql` / `mongosh`). */
  toolPath?: string | null;
  /** `--version` string reported by the resolved tool. */
  toolVersion?: string | null;
  /** Resolver tier that produced `toolPath` — `saved` | `monitool` | `path` | `known` | `glob` | `walk` | `manual`. */
  toolDiscoveredVia?: string | null;
  /** Last probe outcome — `ok` | `auth_failed` | `tcp_unreachable` | `tool_missing` | … See spec §4. */
  status?: string | null;
  /** Stable structured code paired with `status` when the probe failed. See spec §5. */
  errorCode?: string | null;
  /** Truncated stderr / system error message when the probe failed. */
  probeError?: string | null;
  /** Platform-specific remediation text from the agent. Render verbatim in UI. */
  probeHint?: string | null;
  /** RFC-3339 timestamp the cache replace completed (echo of top-level `engines_updated_at`). */
  checkedAt?: string | null;
  /** SemVer of the agent binary that produced this probe. */
  agentVersion?: string | null;
  /** Host system descriptor (top-level `system` object on the response). */
  system?: AgentSystemInfo | null;
  [key: string]: unknown;
}

export interface ServerEngineRow extends RowDataPacket {
  id: number;
  server_id: number;
  engine: "mysql" | "postgres" | "mongo";
  host: string;
  port: number;
  username: string;
  password_encrypted: string;
  auth_options: Record<string, unknown> | null;
  include_databases: string[] | null;
  exclude_databases: string[] | null;
  meta: ServerEngineMeta | null;
  /**
   * Operator-supplied DIRECTORY containing the CLI tool for this engine
   * (e.g. `C:\xampp\mysql\bin`). Forwarded to the agent as
   * `tool_paths_hint[<engine>]` on every push so it overrides the
   * agent's auto-discovery resolver. `NULL` = no override; the agent
   * uses its layered resolver (`saved` → `path` → `known` → …).
   */
  tool_path_hint: string | null;
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface BackupJobRow extends RowDataPacket {
  id: number;
  job_id: string;
  agent_id: number | null;
  server_id: number;
  engines_snapshot: unknown;
  scheduled_for: Date;
  status:
    | "pending"
    | "claimed"
    | "running"
    | "local_ready"
    | "uploading"
    | "completed"
    | "failed"
    | "cancelled";
  triggered_by: "schedule" | "manual_admin" | "manual_collector" | "manual_retry";
  triggered_by_user_id: number | null;
  triggered_by_collector_id: number | null;
  error_message: string | null;
  /** Number of times Monitool has tried to push this job to its agent. */
  dispatch_attempts: number;
  /** Timestamp of the most recent dispatch attempt (UTC). */
  last_dispatch_at: Date | null;
  /** Coarse phase reported by the agent during a running backup. */
  progress_state:
    | "queued"
    | "connecting"
    | "dumping"
    | "compressing"
    | "local_ready"
    | "uploading"
    | "done"
    | "error"
    | null;
  /** 0–100 if the agent can estimate progress, otherwise null. */
  progress_percent: number | null;
  /** Free-form indicator of what the agent is currently working on (e.g. DB name). */
  progress_current: string | null;
  /** Last status / error line from the agent. */
  progress_message: string | null;
  /** Timestamp of the most recent progress report (UTC). */
  progress_updated_at: Date | null;
  /** When the failure-alert email for this job was last sent (UTC). */
  alert_email_sent_at: Date | null;
  /** Phase E — when the agent finished writing the zip to local disk and
   *  notified Monitool via `/api/agent/backup-ready`. */
  local_ready_at: Date | null;
  /** Phase E — size in bytes of the locally-staged zip on the agent. */
  local_size_bytes: number | null;
  /** Phase E — SHA-256 of the locally-staged zip, used both to pre-flight
   *  the upload and to verify it after the chunks land on Monitool. */
  local_sha256: string | null;
  /** Phase E — whether the agent flagged the backup as partial (some DBs
   *  failed) when it reported ready. */
  local_partial: boolean | number | null;
  /** Phase E — human-readable detail of which DBs were partial, if any. */
  local_partial_reason: string | null;
  /** Phase E — count of databases that ended up inside the local zip. */
  local_db_count: number | null;
  /** Phase E — when the upload-permit dispatcher last issued
   *  `POST /api/v1/upload-now` for this job. */
  upload_permit_sent_at: Date | null;
  /** Phase E — number of times Monitool tried to grant an upload permit. */
  upload_attempts: number;
  claimed_at: Date | null;
  started_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
  updated_at: Date;
  server_name?: string;
  project_label?: string;
  agent_hostname?: string;
  agent_endpoint_url?: string | null;
  agent_cert_fingerprint?: string | null;
  agent_monitool_secret_encrypted?: string | null;
  triggered_by_user_name?: string;
}

export interface BackupUploadRow extends RowDataPacket {
  id: number;
  upload_id: string;
  job_id: number;
  total_chunks: number;
  received_chunks: number;
  expected_size_bytes: number | null;
  temp_path: string | null;
  status: "initialized" | "uploading" | "merged" | "failed";
  created_at: Date;
  updated_at: Date;
}

export interface BackupRow extends RowDataPacket {
  id: number;
  backup_id: string;
  job_id: number;
  server_id: number;
  file_name: string;
  file_size: number;
  sha256: string | null;
  manifest: unknown;
  /**
   * Connector Phase 1 unified status enum.
   *
   * New backups always start as `'available'` and move through
   * `distributing` → `fully_distributed` driven by the per-connector
   * ledger (`backup_connector_downloads`). The legacy
   * `assigned`/`downloading`/`downloaded` values are kept for
   * backwards-compat with rows written before the ledger model and
   * are never produced by the new dispatcher / confirm endpoint.
   */
  status:
    | "available"
    | "assigned"
    | "downloading"
    | "downloaded"
    | "distributing"
    | "fully_distributed"
    | "expired"
    | "failed"
    | "partial";
  partial_reason: string | null;
  /** Legacy single-collector pointer; the ledger is the new source of truth. */
  assigned_collector_id: number | null;
  claimed_at: Date | null;
  downloaded_at: Date | null;
  temp_deleted_at: Date | null;
  alert_email_sent: boolean;
  /**
   * Distinct connectors that have confirmed a successful download
   * (state = 'downloaded' in `backup_connector_downloads`). Recomputed
   * from the ledger on every confirm.
   */
  download_count: number;
  /**
   * Threshold for `fully_distributed`. Copied per-row from
   * `backup_min_collector_downloads_to_delete` at create time so that
   * a future per-server override doesn't need a schema rev.
   */
  required_download_count: number;
  created_at: Date;
  updated_at: Date;
  server_name?: string;
  project_label?: string;
  collector_machine_name?: string;
}

/**
 * Per-connector × per-backup ledger. Replaces the old single
 * `backups.assigned_collector_id` pointer. Driven by:
 *
 * - dispatcher (UPSERT `notified` on fan-out),
 * - `/api/collector/pending-backups` (UPSERT `notified` on poll),
 * - `/api/backups/download/{id}` (UPSERT `downloading` on entry),
 * - `/api/backups/confirm` (UPSERT `downloaded` on success).
 *
 * The full picture lives in `docs/db-backup/connectors/phase-1.md`.
 */
/** Connector-reported local backup inventory after retention pruning. */
export interface ConnectorBackupInventoryRow extends RowDataPacket {
  id: number;
  collector_id: number;
  backup_id: number;
  server_id: number;
  reported_at: Date;
  file_size_bytes: number | null;
  retention_tier: "daily" | "weekly" | "yearly" | null;
  created_at: Date;
  updated_at: Date;
}

export interface BackupConnectorDownloadRow extends RowDataPacket {
  id: number;
  backup_id: number;
  collector_id: number;
  state: "notified" | "downloading" | "downloaded" | "failed";
  notified_at: Date;
  download_started_at: Date | null;
  downloaded_at: Date | null;
  bytes_downloaded: number | null;
  /** 1 = connector-reported SHA matches stored hash, 0 = mismatch, NULL = not yet checked. */
  sha256_verified: 0 | 1 | null;
  error_message: string | null;
  attempts: number;
  created_at: Date;
  updated_at: Date;
}

export interface BackupDeliveryAttemptRow extends RowDataPacket {
  id: number;
  backup_id: number;
  collector_id: number;
  attempt_no: number;
  status: "notified" | "timeout" | "failed" | "succeeded";
  notified_at: Date;
  responded_at: Date | null;
  error_message: string | null;
  created_at: Date;
  collector_machine_name?: string;
}

export interface BackupReportRow extends RowDataPacket {
  id: number;
  report_date: Date;
  total_servers: number;
  succeeded: number;
  partial: number;
  failed_jobs: number;
  delivery_failed: number;
  cancelled: number;
  manual_count: number;
  total_size_bytes: number;
  slowest_server_id: number | null;
  slowest_duration_seconds: number | null;
  breakdown: unknown;
  email_sent: boolean;
  completion_email_sent: boolean;
  eod_refreshed_at: Date | null;
  updated_at: Date | null;
  created_at: Date;
  slowest_server_name?: string;
}
