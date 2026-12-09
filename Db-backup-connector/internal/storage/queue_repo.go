package storage

import (
	"database/sql"
	"errors"
	"fmt"
	"time"
)

// QueueRepo owns the `queue` table. It exposes only the operations
// the discovery, downloader, and reconcile loops need — no leaky
// `Exec(sql)` style escape hatches.
type QueueRepo struct {
	db *sql.DB
}

// Upsert inserts a new queue row if the backupId is unseen, otherwise
// refreshes the metadata fields. Existing connector state (state,
// bytes_done, attempts, last_error) is preserved on conflict — the
// dispatcher might re-list a backup we're already downloading.
//
// `created_at_remote` deserves a comment: it is the actual DB-side
// backup creation timestamp and drives the tiered retention classifier.
// It can arrive zero from an older Monitool's BACKUP_READY SSE payload.
// The ON CONFLICT clause uses CASE so:
//
//   - A non-zero incoming value always overwrites the stored one
//     (a /pending-backups poll can correct an SSE row that came in
//     without `createdAt`).
//   - A zero incoming value never clobbers a stored non-zero value.
//
// Storage-side zero values represent "unknown"; a Go zero time is
// normalised to int64 0 here rather than its native -62135596800000
// so the SQL `> 0` test reads naturally.
func (r *QueueRepo) Upsert(item QueueItem) error {
	if item.Priority == "" {
		item.Priority = PriorityNormal
	}
	if item.State == "" {
		item.State = QueueQueued
	}
	if item.EnqueuedAt.IsZero() {
		item.EnqueuedAt = time.Now()
	}
	createdAtRemoteMs := int64(0)
	if !item.CreatedAtRemote.IsZero() {
		createdAtRemoteMs = item.CreatedAtRemote.UnixMilli()
	}
	_, err := r.db.Exec(`
		INSERT INTO queue (
		  backup_id, server_id, server_name, project_label, file_name, file_size,
		  sha256, priority, state, bytes_done, attempts, last_error,
		  created_at_remote, enqueued_at, file_path
		) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT(backup_id) DO UPDATE SET
		  server_name   = excluded.server_name,
		  project_label = excluded.project_label,
		  file_name     = excluded.file_name,
		  file_size     = excluded.file_size,
		  sha256        = excluded.sha256,
		  priority      = excluded.priority,
		  created_at_remote = CASE
		    WHEN excluded.created_at_remote > 0 THEN excluded.created_at_remote
		    ELSE queue.created_at_remote
		  END`,
		item.BackupID, item.ServerID, item.ServerName, item.ProjectLabel, item.FileName, item.FileSize,
		item.SHA256, string(item.Priority), string(item.State), item.BytesDone, item.Attempts, item.LastError,
		createdAtRemoteMs, item.EnqueuedAt.UnixMilli(), item.FilePath,
	)
	if err != nil {
		return fmt.Errorf("queue upsert: %w", err)
	}
	return nil
}

// MarkRevoked moves a queue row to the `revoked` state. The downloader
// loop treats this as a signal to drop work and the reconcile loop
// cleans up any partial file on disk.
func (r *QueueRepo) MarkRevoked(backupID string) error {
	_, err := r.db.Exec(`UPDATE queue SET state='revoked' WHERE backup_id=?`, backupID)
	return err
}

// ClaimNext atomically picks the next runnable backup according to the
// architecture-doc ordering (priority → size → enqueued_at), flips its
// state to `downloading`, and returns the row.
//
// A failed row is eligible to be re-claimed only when **both** of these
// hold:
//   * its attempts count is still below `maxAttempts` (lifetime cap),
//   * its `next_attempt_at` has elapsed (per-row exponential backoff).
//
// This is the single guard against tight retry-storms — without it a
// permanent error like HTTP 410 would have the worker pool burning
// through hundreds of attempts a second.
//
// Returns ErrNotFound when there is nothing eligible to do.
func (r *QueueRepo) ClaimNext(maxAttempts int) (QueueItem, error) {
	if maxAttempts <= 0 {
		maxAttempts = 1
	}
	tx, err := r.db.Begin()
	if err != nil {
		return QueueItem{}, err
	}
	defer func() { _ = tx.Rollback() }()

	nowMs := time.Now().UnixMilli()
	row := tx.QueryRow(`
		SELECT backup_id, server_id, server_name, project_label, file_name, file_size,
		       sha256, priority, state, bytes_done, attempts, last_error,
		       created_at_remote, enqueued_at, started_at, completed_at, file_path
		FROM queue
		WHERE state = 'queued'
		   OR (state = 'failed'
		       AND attempts < ?
		       AND (next_attempt_at IS NULL OR next_attempt_at <= ?))
		ORDER BY
		  CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END,
		  file_size ASC,
		  enqueued_at ASC
		LIMIT 1`, maxAttempts, nowMs)

	item, err := scanQueueRow(row.Scan)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return QueueItem{}, ErrNotFound
		}
		return QueueItem{}, err
	}

	now := time.Now()
	if _, err := tx.Exec(`UPDATE queue
		SET state='downloading',
		    started_at=?,
		    attempts=attempts+1,
		    last_error='',
		    next_attempt_at=NULL
		WHERE backup_id=?`, now.UnixMilli(), item.BackupID); err != nil {
		return QueueItem{}, err
	}
	if err := tx.Commit(); err != nil {
		return QueueItem{}, err
	}
	item.State = QueueDownloading
	item.StartedAt = &now
	item.Attempts++
	return item, nil
}

// UpdateProgress writes a fresh byte counter for a downloading row.
// Called from the downloader's chunk loop; rate-limited at call site.
func (r *QueueRepo) UpdateProgress(backupID string, bytesDone int64) error {
	_, err := r.db.Exec(`UPDATE queue SET bytes_done=? WHERE backup_id=?`, bytesDone, backupID)
	return err
}

// MarkState transitions a queue row, optionally capturing an error
// string. Use FinalizeCompleted / Fail / MarkRevoked instead when those
// fit — this is the low-level escape hatch.
func (r *QueueRepo) MarkState(backupID string, st QueueState, errMsg string) error {
	_, err := r.db.Exec(`UPDATE queue SET state=?, last_error=? WHERE backup_id=?`, string(st), errMsg, backupID)
	return err
}

// Fail records a failure with its error message, leaving the row in
// the `failed` bucket so the next ClaimNext can pick it up. Without a
// retry-after this is equivalent to "available immediately" — prefer
// FailWithBackoff for anything that came from the network.
func (r *QueueRepo) Fail(backupID, msg string) error {
	_, err := r.db.Exec(`UPDATE queue SET state='failed', last_error=?, next_attempt_at=NULL WHERE backup_id=?`, msg, backupID)
	return err
}

// FailWithBackoff is the same as Fail but also stamps a future
// `next_attempt_at` so ClaimNext skips the row until at least
// `retryAfter` has elapsed. Use this for every non-fatal failure that
// originated from the network or the remote server.
func (r *QueueRepo) FailWithBackoff(backupID, msg string, retryAfter time.Duration) error {
	if retryAfter < 0 {
		retryAfter = 0
	}
	nextAt := time.Now().Add(retryAfter).UnixMilli()
	_, err := r.db.Exec(`UPDATE queue SET state='failed', last_error=?, next_attempt_at=? WHERE backup_id=?`, msg, nextAt, backupID)
	return err
}

// ResetForRetry clears retry bookkeeping (attempts, next_attempt_at,
// last_error) and puts the row back into `queued` so a worker picks it
// up immediately. Used by the UI's "Retry" button when the operator
// wants to override the lifetime attempts cap.
func (r *QueueRepo) ResetForRetry(backupID string) error {
	_, err := r.db.Exec(`UPDATE queue
		SET state='queued',
		    attempts=0,
		    last_error='',
		    next_attempt_at=NULL,
		    started_at=NULL,
		    bytes_done=0
		WHERE backup_id=?`, backupID)
	return err
}

// SetFilePath remembers where on disk the (partial or final) file
// lives so reconcile/retention can find it later.
func (r *QueueRepo) SetFilePath(backupID, path string) error {
	_, err := r.db.Exec(`UPDATE queue SET file_path=? WHERE backup_id=?`, path, backupID)
	return err
}

// Delete removes a queue row; used after successful completion +
// confirmation, or to drop a revoked entry.
func (r *QueueRepo) Delete(backupID string) error {
	_, err := r.db.Exec(`DELETE FROM queue WHERE backup_id=?`, backupID)
	return err
}

// List returns rows matching a state filter (empty = all).
func (r *QueueRepo) List(states ...QueueState) ([]QueueItem, error) {
	const base = `SELECT backup_id, server_id, server_name, project_label, file_name, file_size,
	         sha256, priority, state, bytes_done, attempts, last_error,
	         created_at_remote, enqueued_at, started_at, completed_at, file_path
	  FROM queue`
	var (
		rows *sql.Rows
		err  error
	)
	if len(states) == 0 {
		rows, err = r.db.Query(base + ` ORDER BY enqueued_at DESC`)
	} else {
		q := base + ` WHERE state IN (`
		args := make([]any, 0, len(states))
		for i, st := range states {
			if i > 0 {
				q += ","
			}
			q += "?"
			args = append(args, string(st))
		}
		q += `) ORDER BY enqueued_at DESC`
		rows, err = r.db.Query(q, args...)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	// Always return a non-nil slice — repositories that hand back a
	// raw nil get marshalled to JSON `null`, which makes React
	// components calling `.filter()` blow up.
	out := make([]QueueItem, 0)
	for rows.Next() {
		item, err := scanQueueRow(rows.Scan)
		if err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

// ResetAllInFlight unconditionally moves every row that the previous
// process left in an in-flight state (`downloading`, `verifying`,
// `confirming`) back to `queued` and clears `started_at`. Must be
// called once at process startup BEFORE the downloader worker pool
// starts — there can be no real in-flight work in a fresh process, so
// any row in those states is by definition orphaned from a prior
// crash or hard exit. Returns the affected backupIds for logging.
func (r *QueueRepo) ResetAllInFlight() ([]string, error) {
	rows, err := r.db.Query(`SELECT backup_id FROM queue WHERE state IN ('downloading','verifying','confirming')`)
	if err != nil {
		return nil, err
	}
	ids := make([]string, 0)
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			_ = rows.Close()
			return nil, err
		}
		ids = append(ids, id)
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if len(ids) == 0 {
		return ids, nil
	}
	// Deliberately leave `attempts` alone: the lifetime cap is the
	// only thing that protects us from a row that crashes the
	// process on every claim. If a user really wants to retry past
	// the cap, the UI's Retry button calls ResetForRetry which
	// zeros the counter.
	_, err = r.db.Exec(`UPDATE queue
		SET state='queued',
		    started_at=NULL,
		    next_attempt_at=NULL
		WHERE state IN ('downloading','verifying','confirming')`)
	if err != nil {
		return nil, err
	}
	return ids, nil
}

// ResetStuck finds rows that have been in `downloading` longer than
// `olderThan` and moves them back to `queued` so they get re-claimed.
// Returns the affected backupIds for logging.
func (r *QueueRepo) ResetStuck(olderThan time.Duration) ([]string, error) {
	cutoff := time.Now().Add(-olderThan).UnixMilli()
	rows, err := r.db.Query(`SELECT backup_id FROM queue WHERE state='downloading' AND COALESCE(started_at, 0) < ?`, cutoff)
	if err != nil {
		return nil, err
	}
	ids := make([]string, 0)
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			_ = rows.Close()
			return nil, err
		}
		ids = append(ids, id)
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if len(ids) == 0 {
		return ids, nil
	}
	for _, id := range ids {
		if _, err := r.db.Exec(`UPDATE queue SET state='queued', started_at=NULL WHERE backup_id=?`, id); err != nil {
			return nil, err
		}
	}
	return ids, nil
}

type scanner func(dest ...any) error

func scanQueueRow(scan scanner) (QueueItem, error) {
	var (
		item                       QueueItem
		state, priority            string
		createdAt, enqueuedAt      int64
		startedAt, completedAt     sql.NullInt64
	)
	if err := scan(
		&item.BackupID, &item.ServerID, &item.ServerName, &item.ProjectLabel, &item.FileName, &item.FileSize,
		&item.SHA256, &priority, &state, &item.BytesDone, &item.Attempts, &item.LastError,
		&createdAt, &enqueuedAt, &startedAt, &completedAt, &item.FilePath,
	); err != nil {
		return QueueItem{}, err
	}
	item.State = QueueState(state)
	item.Priority = Priority(priority)
	// 0 is the sentinel for "unknown remote creation time" (see Upsert).
	// Map it back to Go's zero Time so callers can use IsZero() instead
	// of comparing against 1970-01-01.
	if createdAt > 0 {
		item.CreatedAtRemote = time.UnixMilli(createdAt)
	}
	item.EnqueuedAt = time.UnixMilli(enqueuedAt)
	if startedAt.Valid {
		t := time.UnixMilli(startedAt.Int64)
		item.StartedAt = &t
	}
	if completedAt.Valid {
		t := time.UnixMilli(completedAt.Int64)
		item.CompletedAt = &t
	}
	return item, nil
}
