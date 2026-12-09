import mysql from "mysql2/promise";
import "dotenv/config";

/**
 * Idempotently add a column to a table when it does not exist yet.
 * Useful for evolving an already-migrated schema without writing
 * separate up/down migration files.
 */
async function ensureColumn(
  conn: mysql.Connection,
  table: string,
  column: string,
  definition: string
) {
  const [rows] = await conn.query<mysql.RowDataPacket[]>(
    `SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [table, column]
  );
  if ((rows[0]?.cnt as number) > 0) return;
  await conn.query(
    `ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${definition}`
  );
  console.log(`  + added column ${table}.${column}`);
}

/**
 * Idempotently add an index. Avoids `CREATE INDEX IF NOT EXISTS` which is
 * not portable across MySQL versions older than 8.0.29.
 */
async function ensureIndex(
  conn: mysql.Connection,
  table: string,
  indexName: string,
  columnsClause: string
) {
  const [rows] = await conn.query<mysql.RowDataPacket[]>(
    `SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?`,
    [table, indexName]
  );
  if ((rows[0]?.cnt as number) > 0) return;
  await conn.query(
    `CREATE INDEX \`${indexName}\` ON \`${table}\` ${columnsClause}`
  );
  console.log(`  + added index ${table}.${indexName}`);
}

async function migrate() {
  const connection = await mysql.createConnection({
    host: process.env.DB_HOST || "localhost",
    port: parseInt(process.env.DB_PORT || "3306"),
    user: process.env.DB_USER || "root",
    password: process.env.DB_PASSWORD || "",
    multipleStatements: true,
  });

  const dbName = process.env.DB_NAME || "deployment_monitor";

  console.log(`Creating database "${dbName}" if not exists...`);
  await connection.query(`CREATE DATABASE IF NOT EXISTS \`${dbName}\``);
  await connection.query(`USE \`${dbName}\``);

  console.log("Running migrations...");

  await connection.query(`
    CREATE TABLE IF NOT EXISTS users (
      id INT PRIMARY KEY AUTO_INCREMENT,
      name VARCHAR(255) NOT NULL,
      email VARCHAR(191) NOT NULL UNIQUE,
      password VARCHAR(255) NOT NULL,
      role ENUM('admin', 'manager') NOT NULL DEFAULT 'manager',
      is_active BOOLEAN NOT NULL DEFAULT true,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      created_by INT NULL,
      FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
    )
  `);
  console.log("  - users table created");

  await connection.query(`
    CREATE TABLE IF NOT EXISTS godaddy_accounts (
      id INT PRIMARY KEY AUTO_INCREMENT,
      account_name VARCHAR(255) NOT NULL,
      email VARCHAR(255) NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      created_by INT NOT NULL,
      FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE CASCADE
    )
  `);
  console.log("  - godaddy_accounts table created");

  await connection.query(`
    CREATE TABLE IF NOT EXISTS services (
      id INT PRIMARY KEY AUTO_INCREMENT,
      origin ENUM('reseller_club', 'godaddy') NOT NULL,
      godaddy_account_id INT NULL,
      service_type VARCHAR(255) NOT NULL,
      name VARCHAR(255) NOT NULL,
      creation_date DATE NULL,
      expiry_date DATE NULL,
      deletion_date DATE NULL,
      customer_id VARCHAR(100) NULL,
      order_id VARCHAR(100) NULL,
      status ENUM('active', 'inactive', 'suspended', 'pending_delete', 'expired') NOT NULL DEFAULT 'active',
      created_by INT NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (godaddy_account_id) REFERENCES godaddy_accounts(id) ON DELETE SET NULL,
      FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE CASCADE,
      INDEX idx_origin (origin),
      INDEX idx_status (status),
      INDEX idx_expiry_date (expiry_date),
      INDEX idx_order_id (order_id)
    )
  `);
  console.log("  - services table created");

  await connection.query(`
    CREATE TABLE IF NOT EXISTS service_history (
      id INT PRIMARY KEY AUTO_INCREMENT,
      service_id INT NOT NULL,
      edited_by INT NOT NULL,
      field_changed VARCHAR(100) NOT NULL,
      old_value TEXT NULL,
      new_value TEXT NULL,
      note TEXT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (service_id) REFERENCES services(id) ON DELETE CASCADE,
      FOREIGN KEY (edited_by) REFERENCES users(id) ON DELETE CASCADE,
      INDEX idx_service_id (service_id),
      INDEX idx_edited_by (edited_by)
    )
  `);
  console.log("  - service_history table created");

  await connection.query(`
    CREATE TABLE IF NOT EXISTS notifications (
      id INT PRIMARY KEY AUTO_INCREMENT,
      service_id INT NOT NULL,
      type ENUM('expiry_warning', 'expired') NOT NULL,
      message TEXT NOT NULL,
      is_read BOOLEAN NOT NULL DEFAULT false,
      email_sent BOOLEAN NOT NULL DEFAULT false,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (service_id) REFERENCES services(id) ON DELETE CASCADE,
      INDEX idx_is_read (is_read),
      INDEX idx_created_at (created_at)
    )
  `);
  console.log("  - notifications table created");

  await connection.query(`
    CREATE TABLE IF NOT EXISTS settings (
      id INT PRIMARY KEY AUTO_INCREMENT,
      setting_key VARCHAR(100) NOT NULL UNIQUE,
      value TEXT NOT NULL,
      updated_by INT NULL,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL
    )
  `);
  console.log("  - settings table created");

  await connection.query(`
    INSERT IGNORE INTO settings (setting_key, value) VALUES
      ('expiry_notification_days', '30,15,7'),
      ('notification_email_recipients', ''),
      ('monitor_check_interval', '1'),
      ('monitor_failure_threshold', '2')
  `);
  console.log("  - default settings seeded");

  // ─── Backup Monitoring Tables ──────────────────────────────────────

  await connection.query(`
    CREATE TABLE IF NOT EXISTS collectors (
      id INT PRIMARY KEY AUTO_INCREMENT,
      collector_id VARCHAR(36) NOT NULL UNIQUE,
      machine_name VARCHAR(255) NOT NULL,
      activation_key_hash VARCHAR(255) NULL,
      token_hash VARCHAR(255) NULL,
      priority INT NOT NULL DEFAULT 1,
      is_active BOOLEAN NOT NULL DEFAULT true,
      last_heartbeat_at DATETIME NULL,
      deleted_at DATETIME NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `);
  console.log("  - collectors table created");

  // Connector Phase 1 — diagnostic columns. `connection_mode` is purely
  // for the dashboard ("did this collector use SSE or polling?"); the
  // dispatcher only looks at `last_heartbeat_at` which is bumped by any
  // authenticated request. `last_sse_connected_at` tracks the most
  // recent SSE handshake.
  await ensureColumn(
    connection,
    "collectors",
    "connection_mode",
    "ENUM('sse','polling','both') NOT NULL DEFAULT 'both'"
  );
  await ensureColumn(
    connection,
    "collectors",
    "last_sse_connected_at",
    "DATETIME NULL"
  );
  // Primary-offline alert cron — tracks observed outage start and the
  // highest 10/30/60-minute threshold already emailed this outage.
  await ensureColumn(
    connection,
    "collectors",
    "offline_since",
    "DATETIME NULL"
  );
  await ensureColumn(
    connection,
    "collectors",
    "offline_alert_level",
    "INT NOT NULL DEFAULT 0"
  );

  await connection.query(`
    CREATE TABLE IF NOT EXISTS agents (
      id INT PRIMARY KEY AUTO_INCREMENT,
      agent_id VARCHAR(36) NOT NULL UNIQUE,
      hostname VARCHAR(255) NOT NULL,
      activation_key_hash VARCHAR(255) NULL,
      token_hash VARCHAR(255) NULL,
      is_active BOOLEAN NOT NULL DEFAULT true,
      last_seen_at DATETIME NULL,
      endpoint_url VARCHAR(191) NULL,
      cert_fingerprint VARCHAR(128) NULL,
      monitool_secret_encrypted TEXT NULL,
      created_by_user_id INT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (created_by_user_id) REFERENCES users(id) ON DELETE SET NULL
    )
  `);
  console.log("  - agents table created");

  // Idempotent column additions for already-migrated databases.
  await ensureColumn(connection, "agents", "endpoint_url", "VARCHAR(500) NULL");
  await ensureColumn(connection, "agents", "cert_fingerprint", "VARCHAR(128) NULL");
  await ensureColumn(connection, "agents", "monitool_secret_encrypted", "TEXT NULL");
  await ensureColumn(connection, "agents", "created_by_user_id", "INT NULL");
  // Recoverable plaintext of the activation key so admins can re-copy
  // it while the agent is still pending. Cleared on successful register.
  await ensureColumn(
    connection,
    "agents",
    "activation_key_encrypted",
    "TEXT NULL"
  );
  // Soft-delete marker. Agents are NEVER hard-deleted once they've
  // registered (token_hash IS NOT NULL) — instead they're archived so
  // their historical backup_jobs / backups rows stay reachable. The
  // only path that still issues a hard `DELETE FROM agents` is
  // `revokePendingAgentAction`, which is guarded against registered
  // rows.
  await ensureColumn(connection, "agents", "deleted_at", "DATETIME NULL");

  await connection.query(`
    CREATE TABLE IF NOT EXISTS servers (
      id INT PRIMARY KEY AUTO_INCREMENT,
      server_name VARCHAR(191) NOT NULL UNIQUE,
      agent_id INT NULL,
      project_label VARCHAR(191) NULL,
      retention_type ENUM('use_global','forever','keep_last_n','older_than_days') NOT NULL DEFAULT 'use_global',
      retention_value INT NULL,
      is_active BOOLEAN NOT NULL DEFAULT true,
      created_by INT NULL,
      deleted_at DATETIME NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE SET NULL,
      FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL,
      INDEX idx_project_label (project_label)
    )
  `);
  console.log("  - servers table created");

  // Already-migrated DBs: relax the NOT NULL on created_by so the agent
  // registration endpoint can auto-provision a server without an admin user.
  // The original FK was ON DELETE CASCADE — we don't need to rewrite it;
  // existing rows keep working.
  await connection.query(
    `ALTER TABLE servers MODIFY COLUMN created_by INT NULL`
  );

  await connection.query(`
    CREATE TABLE IF NOT EXISTS server_engines (
      id INT PRIMARY KEY AUTO_INCREMENT,
      server_id INT NOT NULL,
      engine ENUM('mysql','postgres','mongo') NOT NULL,
      host VARCHAR(255) NOT NULL DEFAULT 'localhost',
      port INT NOT NULL,
      username VARCHAR(255) NOT NULL,
      password_encrypted TEXT NOT NULL,
      auth_options JSON NULL,
      include_databases JSON NULL,
      exclude_databases JSON NULL,
      meta JSON NULL,
      is_active BOOLEAN NOT NULL DEFAULT true,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (server_id) REFERENCES servers(id) ON DELETE CASCADE,
      UNIQUE KEY uq_server_engine (server_id, engine)
    )
  `);
  console.log("  - server_engines table created");

  // Agent-reported probe data: dbVersion, binaryPath, dataDir, checkedAt, probeError
  await ensureColumn(connection, "server_engines", "meta", "JSON NULL");

  // Operator-supplied CLI tool DIRECTORY (not the executable). Sent to the
  // agent via `tool_paths_hint` on every `POST /api/v1/engines/update`
  // push so the agent uses this path instead of its auto-discovery
  // resolver. If the agent rejects the hint (e.g. binary not found), it
  // falls back to its normal resolver tiers and emits a warning we
  // surface in the dashboard. See `docs/db-backup/agentenginsideapi.md`
  // §2.2 + §6 (`toolDiscoveredVia: "monitool"`).
  await ensureColumn(
    connection,
    "server_engines",
    "tool_path_hint",
    "VARCHAR(500) NULL"
  );

  await connection.query(`
    CREATE TABLE IF NOT EXISTS backup_jobs (
      id INT PRIMARY KEY AUTO_INCREMENT,
      job_id VARCHAR(36) NOT NULL UNIQUE,
      agent_id INT NULL,
      server_id INT NOT NULL,
      engines_snapshot JSON NULL,
      scheduled_for DATETIME NOT NULL,
      status ENUM('pending','claimed','running','local_ready','uploading','completed','failed','cancelled') NOT NULL DEFAULT 'pending',
      triggered_by ENUM('schedule','manual_admin','manual_collector','manual_retry') NOT NULL DEFAULT 'schedule',
      triggered_by_user_id INT NULL,
      triggered_by_collector_id INT NULL,
      error_message TEXT NULL,
      dispatch_attempts INT NOT NULL DEFAULT 0,
      last_dispatch_at DATETIME NULL,
      progress_state ENUM('queued','connecting','dumping','compressing','local_ready','uploading','done','error') NULL,
      progress_percent TINYINT UNSIGNED NULL,
      progress_current VARCHAR(191) NULL,
      progress_message TEXT NULL,
      progress_updated_at DATETIME NULL,
      alert_email_sent_at DATETIME NULL,
      claimed_at DATETIME NULL,
      started_at DATETIME NULL,
      completed_at DATETIME NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE SET NULL,
      FOREIGN KEY (server_id) REFERENCES servers(id) ON DELETE CASCADE,
      FOREIGN KEY (triggered_by_user_id) REFERENCES users(id) ON DELETE SET NULL,
      FOREIGN KEY (triggered_by_collector_id) REFERENCES collectors(id) ON DELETE SET NULL,
      INDEX idx_status_scheduled (status, scheduled_for),
      INDEX idx_agent_id (agent_id),
      INDEX idx_server_id (server_id),
      INDEX idx_triggered_by (triggered_by),
      INDEX idx_dispatch (status, scheduled_for, last_dispatch_at)
    )
  `);
  console.log("  - backup_jobs table created");

  await ensureColumn(connection, "backup_jobs", "dispatch_attempts", "INT NOT NULL DEFAULT 0");
  await ensureColumn(connection, "backup_jobs", "last_dispatch_at", "DATETIME NULL");
  await ensureColumn(
    connection,
    "backup_jobs",
    "progress_state",
    "ENUM('queued','connecting','dumping','compressing','local_ready','uploading','done','error') NULL"
  );
  await ensureColumn(connection, "backup_jobs", "progress_percent", "TINYINT UNSIGNED NULL");
  await ensureColumn(connection, "backup_jobs", "progress_current", "VARCHAR(255) NULL");
  await ensureColumn(connection, "backup_jobs", "progress_message", "TEXT NULL");
  await ensureColumn(connection, "backup_jobs", "progress_updated_at", "DATETIME NULL");
  // Timestamp of the most recent failure-alert email Monitool sent for this
  // job. Surfaced in the Jobs detail modal so operators can see when (and
  // whether) recipients have already been notified.
  await ensureColumn(connection, "backup_jobs", "alert_email_sent_at", "DATETIME NULL");

  // Phase E — broadcast-trigger + throttled upload queue. The agent now
  // produces the zip on local disk first, notifies Monitool via
  // `/api/agent/backup-ready`, and waits for an upload-permit RPC before
  // streaming chunks. These columns track that handshake.
  await ensureColumn(connection, "backup_jobs", "local_ready_at", "DATETIME NULL");
  await ensureColumn(connection, "backup_jobs", "local_size_bytes", "BIGINT UNSIGNED NULL");
  await ensureColumn(connection, "backup_jobs", "local_sha256", "CHAR(64) NULL");
  await ensureColumn(connection, "backup_jobs", "local_partial", "TINYINT(1) NOT NULL DEFAULT 0");
  await ensureColumn(connection, "backup_jobs", "local_partial_reason", "TEXT NULL");
  await ensureColumn(connection, "backup_jobs", "local_db_count", "INT NULL");
  await ensureColumn(connection, "backup_jobs", "upload_permit_sent_at", "DATETIME NULL");
  await ensureColumn(connection, "backup_jobs", "upload_attempts", "INT NOT NULL DEFAULT 0");

  // Widen status ENUM to include the new 'local_ready' state for existing
  // databases that were migrated before Phase E. Idempotent — MySQL accepts
  // MODIFY COLUMN with the same ENUM set as a no-op.
  await connection.query(
    `ALTER TABLE backup_jobs MODIFY COLUMN status ENUM(
      'pending','claimed','running','local_ready','uploading','completed','failed','cancelled'
    ) NOT NULL DEFAULT 'pending'`
  );
  await connection.query(
    `ALTER TABLE backup_jobs MODIFY COLUMN progress_state ENUM(
      'queued','connecting','dumping','compressing','local_ready','uploading','done','error'
    ) NULL`
  );

  // FIFO pick index for dispatchUploadPermits.
  await ensureIndex(connection, "backup_jobs", "idx_local_ready", "(status, local_ready_at)");

  await connection.query(`
    CREATE TABLE IF NOT EXISTS backup_uploads (
      id INT PRIMARY KEY AUTO_INCREMENT,
      upload_id VARCHAR(36) NOT NULL UNIQUE,
      job_id INT NOT NULL,
      total_chunks INT NOT NULL DEFAULT 0,
      received_chunks INT NOT NULL DEFAULT 0,
      expected_size_bytes BIGINT NULL,
      temp_path VARCHAR(500) NULL,
      status ENUM('initialized','uploading','merged','failed') NOT NULL DEFAULT 'initialized',
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (job_id) REFERENCES backup_jobs(id) ON DELETE CASCADE
    )
  `);
  console.log("  - backup_uploads table created");

  await connection.query(`
    CREATE TABLE IF NOT EXISTS backups (
      id INT PRIMARY KEY AUTO_INCREMENT,
      backup_id VARCHAR(36) NOT NULL UNIQUE,
      job_id INT NOT NULL,
      server_id INT NOT NULL,
      file_name VARCHAR(255) NOT NULL,
      file_size BIGINT NOT NULL DEFAULT 0,
      sha256 VARCHAR(64) NULL,
      manifest JSON NULL,
      status ENUM('available','assigned','downloading','downloaded','distributing','fully_distributed','expired','failed','partial') NOT NULL DEFAULT 'available',
      partial_reason TEXT NULL,
      assigned_collector_id INT NULL,
      claimed_at DATETIME NULL,
      downloaded_at DATETIME NULL,
      temp_deleted_at DATETIME NULL,
      alert_email_sent BOOLEAN NOT NULL DEFAULT false,
      download_count INT NOT NULL DEFAULT 0,
      required_download_count INT NOT NULL DEFAULT 2,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (job_id) REFERENCES backup_jobs(id) ON DELETE CASCADE,
      FOREIGN KEY (server_id) REFERENCES servers(id) ON DELETE CASCADE,
      FOREIGN KEY (assigned_collector_id) REFERENCES collectors(id) ON DELETE SET NULL,
      INDEX idx_status_created (status, created_at),
      INDEX idx_server_created (server_id, created_at)
    )
  `);
  console.log("  - backups table created");

  // Connector Phase 1 — expand status ENUM and add the ≥N-of-M
  // retention counters. `assigned`/`downloading`/`downloaded` are kept
  // in the ENUM for backwards compatibility with rows created before
  // Phase 1; the new dispatcher only ever writes 'available',
  // 'distributing', 'fully_distributed', 'expired', 'failed',
  // 'partial'.
  await connection.query(
    `ALTER TABLE backups MODIFY COLUMN status ENUM(
      'available','assigned','downloading','downloaded',
      'distributing','fully_distributed',
      'expired','failed','partial'
    ) NOT NULL DEFAULT 'available'`
  );
  await ensureColumn(
    connection,
    "backups",
    "download_count",
    "INT NOT NULL DEFAULT 0"
  );
  await ensureColumn(
    connection,
    "backups",
    "required_download_count",
    "INT NOT NULL DEFAULT 2"
  );

  // Migrate legacy status values into the new model on first run. The
  // statements are idempotent — re-running the migration won't touch
  // rows that already moved.
  // 'downloaded' (legacy single-collector "done") → treat as fully
  // distributed (the file was successfully picked up by at least one
  // collector under the old rules; we don't have a second copy but the
  // backup is no longer in the work queue).
  await connection.query(
    `UPDATE backups
       SET status = 'fully_distributed',
           download_count = GREATEST(download_count, 1)
     WHERE status = 'downloaded'`
  );
  // 'assigned' / 'downloading' (legacy in-flight) → drop back to
  // 'available' so the new fan-out dispatcher re-offers them to every
  // online connector.
  await connection.query(
    `UPDATE backups
       SET status = 'available',
           assigned_collector_id = NULL,
           claimed_at = NULL
     WHERE status IN ('assigned','downloading')`
  );

  await connection.query(`
    CREATE TABLE IF NOT EXISTS backup_connector_downloads (
      id INT PRIMARY KEY AUTO_INCREMENT,
      backup_id INT NOT NULL,
      collector_id INT NOT NULL,
      state ENUM('notified','downloading','downloaded','failed')
        NOT NULL DEFAULT 'notified',
      notified_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      download_started_at DATETIME NULL,
      downloaded_at DATETIME NULL,
      bytes_downloaded BIGINT NULL,
      sha256_verified TINYINT(1) NULL,
      error_message TEXT NULL,
      attempts INT NOT NULL DEFAULT 0,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,
      CONSTRAINT fk_bcd_backup
        FOREIGN KEY (backup_id) REFERENCES backups(id) ON DELETE CASCADE,
      CONSTRAINT fk_bcd_collector
        FOREIGN KEY (collector_id) REFERENCES collectors(id) ON DELETE CASCADE,
      UNIQUE KEY uq_backup_collector (backup_id, collector_id),
      INDEX idx_collector_state (collector_id, state),
      INDEX idx_backup_state (backup_id, state)
    )
  `);
  console.log("  - backup_connector_downloads table created");

  // Connector inventory sync — connector reports which backups it still
  // holds locally after applying its 3-tier retention policy.
  await connection.query(`
    CREATE TABLE IF NOT EXISTS connector_backup_inventory (
      id INT PRIMARY KEY AUTO_INCREMENT,
      collector_id INT NOT NULL,
      backup_id INT NOT NULL,
      server_id INT NOT NULL,
      reported_at DATETIME NOT NULL,
      file_size_bytes BIGINT NULL,
      retention_tier ENUM('daily','weekly','yearly') NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,
      CONSTRAINT fk_cbi_collector
        FOREIGN KEY (collector_id) REFERENCES collectors(id) ON DELETE CASCADE,
      CONSTRAINT fk_cbi_backup
        FOREIGN KEY (backup_id) REFERENCES backups(id) ON DELETE CASCADE,
      CONSTRAINT fk_cbi_server
        FOREIGN KEY (server_id) REFERENCES servers(id) ON DELETE CASCADE,
      UNIQUE KEY uq_collector_backup (collector_id, backup_id),
      INDEX idx_collector_server (collector_id, server_id)
    )
  `);
  console.log("  - connector_backup_inventory table created");

  // 3-tier retention policy defaults per connector.
  await ensureColumn(
    connection,
    "collectors",
    "inventory_reported_at",
    "DATETIME NULL"
  );
  await ensureColumn(
    connection,
    "collectors",
    "retention_daily_days",
    "INT NOT NULL DEFAULT 7"
  );
  await ensureColumn(
    connection,
    "collectors",
    "retention_weekly_sundays",
    "INT NOT NULL DEFAULT 4"
  );
  await ensureColumn(
    connection,
    "collectors",
    "retention_yearly_slots",
    "INT NOT NULL DEFAULT 12"
  );

  // Per-server override for the daily retention tier only.
  await ensureColumn(
    connection,
    "servers",
    "retention_days",
    "INT NULL"
  );

  await connection.query(`
    CREATE TABLE IF NOT EXISTS backup_delivery_attempts (
      id INT PRIMARY KEY AUTO_INCREMENT,
      backup_id INT NOT NULL,
      collector_id INT NOT NULL,
      attempt_no INT NOT NULL DEFAULT 1,
      status ENUM('notified','timeout','failed','succeeded') NOT NULL DEFAULT 'notified',
      notified_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      responded_at DATETIME NULL,
      error_message TEXT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (backup_id) REFERENCES backups(id) ON DELETE CASCADE,
      FOREIGN KEY (collector_id) REFERENCES collectors(id) ON DELETE CASCADE,
      INDEX idx_backup_id (backup_id)
    )
  `);
  console.log("  - backup_delivery_attempts table created");

  await connection.query(`
    CREATE TABLE IF NOT EXISTS backup_reports (
      id INT PRIMARY KEY AUTO_INCREMENT,
      report_date DATE NOT NULL UNIQUE,
      total_servers INT NOT NULL DEFAULT 0,
      succeeded INT NOT NULL DEFAULT 0,
      partial INT NOT NULL DEFAULT 0,
      failed_jobs INT NOT NULL DEFAULT 0,
      delivery_failed INT NOT NULL DEFAULT 0,
      cancelled INT NOT NULL DEFAULT 0,
      manual_count INT NOT NULL DEFAULT 0,
      total_size_bytes BIGINT NOT NULL DEFAULT 0,
      slowest_server_id INT NULL,
      slowest_duration_seconds INT NULL,
      breakdown JSON NULL,
      email_sent BOOLEAN NOT NULL DEFAULT false,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (slowest_server_id) REFERENCES servers(id) ON DELETE SET NULL
    )
  `);
  console.log("  - backup_reports table created");

  // Seed backup-related settings
  //
  // NOTE on `backup_window_minutes`: in Phase E the scheduler no longer
  // staggers linearly across this window — it now applies a uniform
  // random JITTER in `[0, window)` so every agent gets triggered within
  // ~1 minute by default. The 240-minute legacy stagger is replaced by
  // the upload-permit dispatcher's sliding-window cap
  // (`backup_upload_max_concurrent`, default 10).
  await connection.query(`
    INSERT IGNORE INTO settings (setting_key, value) VALUES
      ('backup_schedule_time', '12:00'),
      ('backup_window_minutes', '1'),
      ('backup_max_concurrent', '20'),
      ('backup_upload_max_concurrent', '10'),
      ('backup_temp_dir', './storage/temp'),
      ('backup_failover_timeout_minutes', '10'),
      ('backup_chunk_size_bytes', '10485760'),
      ('backup_collector_offline_threshold_seconds', '180'),
      ('backup_alert_recipients', ''),
      ('backup_alert_on_job_failure', '1'),
      ('backup_alert_on_partial', '1'),
      ('backup_alert_on_delivery_failure', '1'),
      ('backup_send_daily_report', '1'),
      ('backup_daily_report_time', '23:59'),
      ('backup_max_collectors', '6'),
      ('backup_min_collector_downloads_to_delete', '2'),
      ('backup_collector_polling_interval_seconds', '120'),
      ('backup_pending_backup_max_age_hours', '72'),
      ('backup_alert_on_under_distributed_after_hours', '24'),
      ('backup_collector_servers_cache_ttl_seconds', '86400'),
      ('backup_send_completion_summary', '1'),
      ('backup_completion_summary_fallback_time', '17:30')
  `);
  console.log("  - backup settings seeded");

  // Completion-summary email tracking. The daily-report email and the
  // end-of-day completion-summary email both target the same report
  // row but fire from independent triggers, so they need separate
  // "already-sent" gates to stay idempotent under tick churn.
  await ensureColumn(
    connection,
    "backup_reports",
    "completion_email_sent",
    "BOOLEAN NOT NULL DEFAULT false"
  );

  await ensureColumn(
    connection,
    "backup_reports",
    "eod_refreshed_at",
    "DATETIME NULL"
  );

  await ensureColumn(
    connection,
    "backup_reports",
    "updated_at",
    "DATETIME NULL"
  );

  await connection.query(`
    CREATE TABLE IF NOT EXISTS monitored_sites (
      id INT PRIMARY KEY AUTO_INCREMENT,
      url VARCHAR(191) NOT NULL UNIQUE,
      keyword VARCHAR(191) NOT NULL,
      status ENUM('active', 'paused') NOT NULL DEFAULT 'active',
      is_down BOOLEAN NOT NULL DEFAULT false,
      consecutive_failures INT NOT NULL DEFAULT 0,
      consecutive_successes INT NOT NULL DEFAULT 0,
      last_checked DATETIME NULL,
      last_response_time INT NULL,
      created_by INT NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE CASCADE,
      INDEX idx_status (status),
      INDEX idx_is_down (is_down)
    )
  `);
  console.log("  - monitored_sites table created");

  await connection.query(`
    CREATE TABLE IF NOT EXISTS monitor_emails (
      id INT PRIMARY KEY AUTO_INCREMENT,
      email VARCHAR(191) NOT NULL UNIQUE,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  console.log("  - monitor_emails table created");

  await connection.query(`
    CREATE TABLE IF NOT EXISTS monitor_alerts (
      id INT PRIMARY KEY AUTO_INCREMENT,
      site_id INT NOT NULL,
      type ENUM('down', 'recovery') NOT NULL,
      message TEXT NOT NULL,
      email_sent BOOLEAN NOT NULL DEFAULT false,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (site_id) REFERENCES monitored_sites(id) ON DELETE CASCADE,
      INDEX idx_site_id (site_id),
      INDEX idx_created_at (created_at)
    )
  `);
  console.log("  - monitor_alerts table created");

  await connection.end();
  console.log("Migration complete!");
}

migrate().catch((err) => {
  console.error("Migration failed:", err);
  process.exit(1);
});
