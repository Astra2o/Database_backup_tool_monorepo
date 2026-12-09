package storage

import (
	"database/sql"
	"fmt"
	"strings"
	"time"
)

// HistoryRepo manages the immutable record of every backup attempt
// the connector has processed. It's the source of truth for the
// History UI and for the retention service.
type HistoryRepo struct {
	db *sql.DB
}

// Insert records a finished attempt and returns its assigned id.
// The retention service later updates `purged_at` when it deletes
// the file from disk.
func (r *HistoryRepo) Insert(it HistoryItem) (int64, error) {
	var expires sql.NullInt64
	if it.RetentionExpiresAt != nil {
		expires = sql.NullInt64{Int64: it.RetentionExpiresAt.UnixMilli(), Valid: true}
	}
	res, err := r.db.Exec(`
		INSERT INTO history (
		  backup_id, server_id, server_name, file_name, file_size, sha256,
		  file_path, downloaded_at, duration_ms, outcome, error_message,
		  retention_expires_at, backup_created_at
		) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		it.BackupID, it.ServerID, it.ServerName, it.FileName, it.FileSize, it.SHA256,
		it.FilePath, it.DownloadedAt.UnixMilli(), it.DurationMs, string(it.Outcome), it.ErrorMessage,
		expires, it.BackupCreatedAt.UnixMilli(),
	)
	if err != nil {
		return 0, fmt.Errorf("history insert: %w", err)
	}
	return res.LastInsertId()
}

// MarkPurged is called by the retention service once it removes a
// file from disk; clears file_path and sets purged_at.
func (r *HistoryRepo) MarkPurged(id int64) error {
	_, err := r.db.Exec(`UPDATE history SET purged_at=?, file_path='' WHERE id=?`, time.Now().UnixMilli(), id)
	return err
}

// DeletePurged hard-deletes history rows whose `purged_at` is older
// than `cutoff`. Used by the retention service to keep the connector's
// own SQLite database from growing forever — the backup file on disk
// is already gone (MarkPurged ran first), so all we are reclaiming here
// is the audit-trail metadata once the operator no longer needs it.
//
// Returns the number of rows deleted.
func (r *HistoryRepo) DeletePurged(cutoff time.Time) (int64, error) {
	res, err := r.db.Exec(`DELETE FROM history
		WHERE purged_at IS NOT NULL AND purged_at <= ?`, cutoff.UnixMilli())
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

// ListOnDiskForRetention returns every non-purged, file-on-disk row
// for one server, ordered by backup_created_at DESC. The retention
// service feeds this list to the classifier and the classifier emits
// keep/drop sets.
//
// Failed/SHA-mismatch rows are excluded by the file_path filter — they
// have no file to purge so the classifier should not see them.
func (r *HistoryRepo) ListOnDiskForRetention(serverID int) ([]HistoryItem, error) {
	rows, err := r.db.Query(`
		SELECT id, backup_id, server_id, server_name, file_name, file_size, sha256,
		       file_path, COALESCE(backup_created_at, downloaded_at), downloaded_at,
		       duration_ms, outcome, error_message,
		       retention_expires_at, purged_at
		FROM history
		WHERE server_id = ?
		  AND purged_at IS NULL
		  AND file_path != ''
		ORDER BY COALESCE(backup_created_at, downloaded_at) DESC`, serverID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanHistoryRowsWithCreated(rows)
}

// DistinctServersForRetention returns the set of server IDs that have
// at least one on-disk history row. The retention sweep iterates these
// and runs the classifier per server.
func (r *HistoryRepo) DistinctServersForRetention() ([]int, error) {
	rows, err := r.db.Query(`SELECT DISTINCT server_id FROM history
		WHERE purged_at IS NULL AND file_path != ''
		ORDER BY server_id ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]int, 0)
	for rows.Next() {
		var id int
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

// MarkExpiredBatch sets retention_expires_at to a past instant (1ms
// epoch) for the given history ids. The existing DueForPurge sweep
// then picks them up unchanged.
//
// Empty input is a no-op.
func (r *HistoryRepo) MarkExpiredBatch(ids []int64) error {
	if len(ids) == 0 {
		return nil
	}
	q, args := buildInQuery(`UPDATE history SET retention_expires_at = 1 WHERE id IN`, ids)
	_, err := r.db.Exec(q, args...)
	return err
}

// MarkRetainedBatch clears retention_expires_at for the given ids.
// Defensive: handles the case where the operator widens the policy
// (e.g. weekly 4 → 8) and a previously-expired row should now be
// retained again.
//
// Empty input is a no-op.
func (r *HistoryRepo) MarkRetainedBatch(ids []int64) error {
	if len(ids) == 0 {
		return nil
	}
	q, args := buildInQuery(`UPDATE history SET retention_expires_at = NULL WHERE id IN`, ids)
	_, err := r.db.Exec(q, args...)
	return err
}

// buildInQuery is a small helper that turns a leading SQL fragment
// plus a list of int64 ids into a parameterised query of the form
// `<prefix> (?, ?, ?)` with the matching args slice. Keeps the bulk
// helpers above readable and avoids string concatenation of values.
func buildInQuery(prefix string, ids []int64) (string, []any) {
	var b strings.Builder
	b.WriteString(prefix)
	b.WriteString(" (")
	args := make([]any, len(ids))
	for i, id := range ids {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteByte('?')
		args[i] = id
	}
	b.WriteByte(')')
	return b.String(), args
}

// DueForPurge returns rows whose retention expired and whose file is
// still on disk. The retention service iterates and deletes.
func (r *HistoryRepo) DueForPurge(now time.Time, limit int) ([]HistoryItem, error) {
	rows, err := r.db.Query(`
		SELECT id, backup_id, server_id, server_name, file_name, file_size, sha256,
		       file_path, COALESCE(backup_created_at, downloaded_at), downloaded_at,
		       duration_ms, outcome, error_message,
		       retention_expires_at, purged_at
		FROM history
		WHERE purged_at IS NULL
		  AND file_path != ''
		  AND retention_expires_at IS NOT NULL
		  AND retention_expires_at <= ?
		ORDER BY retention_expires_at ASC
		LIMIT ?`, now.UnixMilli(), limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanHistoryRowsWithCreated(rows)
}

// Filter is the subset of options the History UI exposes.
type HistoryFilter struct {
	ServerID *int           `json:"serverId,omitempty"`
	Outcome  HistoryOutcome `json:"outcome,omitempty"`
	Limit    int            `json:"limit"`
}

// List returns rows for the UI, newest first.
func (r *HistoryRepo) List(f HistoryFilter) ([]HistoryItem, error) {
	limit := f.Limit
	if limit <= 0 || limit > 1000 {
		limit = 200
	}
	q := `SELECT id, backup_id, server_id, server_name, file_name, file_size, sha256,
	             file_path, COALESCE(backup_created_at, downloaded_at), downloaded_at,
	             duration_ms, outcome, error_message,
	             retention_expires_at, purged_at
	      FROM history WHERE 1=1`
	args := []any{}
	if f.ServerID != nil {
		q += ` AND server_id = ?`
		args = append(args, *f.ServerID)
	}
	if f.Outcome != "" {
		q += ` AND outcome = ?`
		args = append(args, string(f.Outcome))
	}
	q += ` ORDER BY downloaded_at DESC LIMIT ?`
	args = append(args, limit)
	rows, err := r.db.Query(q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanHistoryRowsWithCreated(rows)
}

// ListForServer returns history rows for a single server, newest
// first. When `onlyOnDisk` is true we exclude rows that have been
// purged by retention (or never had a file path), so the caller can
// safely offer "open in Explorer / open file" actions on every row.
//
// `limit` ≤ 0 means "no explicit cap"; we still clamp to 1000 to
// keep memory bounded.
func (r *HistoryRepo) ListForServer(serverID int, limit int, onlyOnDisk bool) ([]HistoryItem, error) {
	if limit <= 0 || limit > 1000 {
		limit = 1000
	}
	q := `SELECT id, backup_id, server_id, server_name, file_name, file_size, sha256,
	             file_path, COALESCE(backup_created_at, downloaded_at), downloaded_at,
	             duration_ms, outcome, error_message,
	             retention_expires_at, purged_at
	      FROM history WHERE server_id = ?`
	if onlyOnDisk {
		q += ` AND purged_at IS NULL AND file_path != ''`
	}
	q += ` ORDER BY downloaded_at DESC LIMIT ?`
	rows, err := r.db.Query(q, serverID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanHistoryRowsWithCreated(rows)
}

// DistinctServers returns one (serverID, serverName) pair per server
// that has ever recorded a history row. The Servers UI uses this to
// fall back when the server cache is empty (e.g. the user is offline
// and the daily /servers fetch has not happened yet) so the operator
// can still see and act on what has already been downloaded.
func (r *HistoryRepo) DistinctServers() ([]CachedServer, error) {
	rows, err := r.db.Query(`
		SELECT server_id, MAX(server_name)
		FROM history
		GROUP BY server_id
		ORDER BY server_id ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]CachedServer, 0)
	for rows.Next() {
		var (
			id   int
			name string
		)
		if err := rows.Scan(&id, &name); err != nil {
			return nil, err
		}
		out = append(out, CachedServer{ServerID: id, PayloadJSON: name})
	}
	return out, rows.Err()
}

// CountByOutcomeToday is used by the dashboard counters.
func (r *HistoryRepo) CountByOutcomeToday(outcome HistoryOutcome) (int, error) {
	start := startOfDay(time.Now()).UnixMilli()
	row := r.db.QueryRow(`SELECT COUNT(*) FROM history WHERE outcome=? AND downloaded_at >= ?`, string(outcome), start)
	var n int
	return n, row.Scan(&n)
}

// TotalSizeBytes returns the sum of file_size of non-purged rows.
func (r *HistoryRepo) TotalSizeBytes() (int64, error) {
	row := r.db.QueryRow(`SELECT COALESCE(SUM(file_size), 0) FROM history WHERE purged_at IS NULL AND outcome='success'`)
	var n int64
	return n, row.Scan(&n)
}

func startOfDay(t time.Time) time.Time {
	y, m, d := t.Date()
	return time.Date(y, m, d, 0, 0, 0, 0, t.Location())
}

// scanHistoryRowsWithCreated reads rows whose SELECT list begins with
// the same 15 columns produced by ListOnDiskForRetention / List /
// ListForServer / DueForPurge:
//
//	id, backup_id, server_id, server_name, file_name, file_size, sha256,
//	file_path, backup_created_at, downloaded_at, duration_ms, outcome,
//	error_message, retention_expires_at, purged_at
func scanHistoryRowsWithCreated(rows *sql.Rows) ([]HistoryItem, error) {
	out := make([]HistoryItem, 0)
	for rows.Next() {
		var (
			it              HistoryItem
			outcome         string
			backupCreatedAt int64
			downloadedAt    int64
			expiresAt       sql.NullInt64
			purgedAt        sql.NullInt64
		)
		if err := rows.Scan(
			&it.ID, &it.BackupID, &it.ServerID, &it.ServerName, &it.FileName, &it.FileSize, &it.SHA256,
			&it.FilePath, &backupCreatedAt, &downloadedAt, &it.DurationMs, &outcome, &it.ErrorMessage,
			&expiresAt, &purgedAt,
		); err != nil {
			return nil, err
		}
		it.Outcome = HistoryOutcome(outcome)
		it.BackupCreatedAt = time.UnixMilli(backupCreatedAt)
		it.DownloadedAt = time.UnixMilli(downloadedAt)
		if expiresAt.Valid {
			t := time.UnixMilli(expiresAt.Int64)
			it.RetentionExpiresAt = &t
		}
		if purgedAt.Valid {
			t := time.UnixMilli(purgedAt.Int64)
			it.PurgedAt = &t
		}
		out = append(out, it)
	}
	return out, rows.Err()
}
