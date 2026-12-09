package storage

import (
	"database/sql"
	"fmt"
)

// migration is one ordered DDL step. Adding a new migration is the only
// supported way to evolve the schema — never edit a past migration in
// place once it has shipped.
type migration struct {
	id  int
	sql string
}

var migrations = []migration{
	{
		id: 1,
		sql: `
CREATE TABLE queue (
  backup_id            TEXT PRIMARY KEY,
  server_id            INTEGER NOT NULL,
  server_name          TEXT    NOT NULL,
  project_label        TEXT    NOT NULL DEFAULT '',
  file_name            TEXT    NOT NULL,
  file_size            INTEGER NOT NULL,
  sha256               TEXT    NOT NULL,
  priority             TEXT    NOT NULL DEFAULT 'normal',
  state                TEXT    NOT NULL DEFAULT 'queued',
  bytes_done           INTEGER NOT NULL DEFAULT 0,
  attempts             INTEGER NOT NULL DEFAULT 0,
  last_error           TEXT    NOT NULL DEFAULT '',
  created_at_remote    INTEGER NOT NULL,
  enqueued_at          INTEGER NOT NULL,
  started_at           INTEGER,
  completed_at         INTEGER,
  file_path            TEXT    NOT NULL DEFAULT ''
);
CREATE INDEX idx_queue_state ON queue(state);
CREATE INDEX idx_queue_priority ON queue(priority, file_size, enqueued_at);

CREATE TABLE history (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  backup_id            TEXT    NOT NULL,
  server_id            INTEGER NOT NULL,
  server_name          TEXT    NOT NULL,
  file_name            TEXT    NOT NULL,
  file_size            INTEGER NOT NULL,
  sha256               TEXT    NOT NULL,
  file_path            TEXT    NOT NULL DEFAULT '',
  downloaded_at        INTEGER NOT NULL,
  duration_ms          INTEGER NOT NULL DEFAULT 0,
  outcome              TEXT    NOT NULL,
  error_message        TEXT    NOT NULL DEFAULT '',
  retention_expires_at INTEGER,
  purged_at            INTEGER
);
CREATE INDEX idx_history_server ON history(server_id);
CREATE INDEX idx_history_outcome ON history(outcome);
CREATE INDEX idx_history_retention ON history(retention_expires_at);
CREATE INDEX idx_history_downloaded ON history(downloaded_at DESC);

CREATE TABLE servers_cache (
  server_id    INTEGER PRIMARY KEY,
  payload_json TEXT    NOT NULL,
  fetched_at   INTEGER NOT NULL
);

CREATE TABLE server_overrides (
  server_id          INTEGER PRIMARY KEY,
  server_name        TEXT    NOT NULL DEFAULT '',
  retention_days     INTEGER,
  priority_override  TEXT,
  notes              TEXT    NOT NULL DEFAULT '',
  updated_at         INTEGER NOT NULL
);

CREATE TABLE poll_state (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

CREATE TABLE app_settings (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);
`,
	},
	{
		// v2 — retry backoff column + lifetime attempts cap.
		//
		// Without next_attempt_at the worker pool re-claims a 'failed'
		// row the instant it is written, causing a tight retry loop
		// (especially with 410 Gone responses). We now persist when a
		// failed row is eligible to be re-tried; ClaimNext honours it.
		id: 2,
		sql: `
ALTER TABLE queue ADD COLUMN next_attempt_at INTEGER;
CREATE INDEX IF NOT EXISTS idx_queue_next_attempt ON queue(state, next_attempt_at);
`,
	},
	{
		// v3 — actual DB-side backup creation timestamp on history.
		//
		// The tiered retention policy (daily / weekly Sundays / yearly
		// monthly anchors) classifies rows by the date the backup was
		// created on the source DB, not by when the connector
		// downloaded the file. Polling already carries this value as
		// queue.created_at_remote; we now mirror it onto history so the
		// classifier can read a single column.
		//
		// Backfill copies downloaded_at into the new column for legacy
		// rows — best-effort, since the real remote time was never
		// recorded on those. New rows always carry the real value.
		id: 3,
		sql: `
ALTER TABLE history ADD COLUMN backup_created_at INTEGER;
UPDATE history SET backup_created_at = downloaded_at WHERE backup_created_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_history_backup_created ON history(server_id, backup_created_at DESC);
`,
	},
}

func migrate(conn *sql.DB) error {
	if _, err := conn.Exec(`CREATE TABLE IF NOT EXISTS schema_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL);`); err != nil {
		return err
	}
	if _, err := conn.Exec(`INSERT OR IGNORE INTO schema_version (id, version) VALUES (1, 0);`); err != nil {
		return err
	}

	var current int
	if err := conn.QueryRow(`SELECT version FROM schema_version WHERE id = 1`).Scan(&current); err != nil {
		return fmt.Errorf("read schema_version: %w", err)
	}

	for _, m := range migrations {
		if m.id <= current {
			continue
		}
		tx, err := conn.Begin()
		if err != nil {
			return err
		}
		if _, err := tx.Exec(m.sql); err != nil {
			_ = tx.Rollback()
			return fmt.Errorf("migration %d: %w", m.id, err)
		}
		if _, err := tx.Exec(`UPDATE schema_version SET version = ? WHERE id = 1`, m.id); err != nil {
			_ = tx.Rollback()
			return err
		}
		if err := tx.Commit(); err != nil {
			return err
		}
	}
	return nil
}
