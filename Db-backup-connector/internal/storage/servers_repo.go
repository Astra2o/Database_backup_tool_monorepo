package storage

import (
	"database/sql"
	"errors"
	"time"
)

// ServersRepo caches the JSON payload returned by /api/collector/servers
// so the GUI table renders instantly on app boot, without a network
// round-trip. We store the payload verbatim (one JSON object per row)
// to stay decoupled from server-side schema changes.
type ServersRepo struct {
	db *sql.DB
}

// ReplaceAll wipes the cache and re-inserts the supplied set under one
// transaction. The connector calls this once a day after a successful
// /servers fetch.
func (r *ServersRepo) ReplaceAll(items []CachedServer) error {
	tx, err := r.db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.Exec(`DELETE FROM servers_cache`); err != nil {
		return err
	}
	stmt, err := tx.Prepare(`INSERT INTO servers_cache (server_id, payload_json, fetched_at) VALUES (?,?,?)`)
	if err != nil {
		return err
	}
	defer stmt.Close()
	for _, it := range items {
		if _, err := stmt.Exec(it.ServerID, it.PayloadJSON, it.FetchedAt.UnixMilli()); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// All returns the cached server rows in stable order (by server_id).
func (r *ServersRepo) All() ([]CachedServer, error) {
	rows, err := r.db.Query(`SELECT server_id, payload_json, fetched_at FROM servers_cache ORDER BY server_id ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]CachedServer, 0)
	for rows.Next() {
		var (
			it CachedServer
			ts int64
		)
		if err := rows.Scan(&it.ServerID, &it.PayloadJSON, &ts); err != nil {
			return nil, err
		}
		it.FetchedAt = time.UnixMilli(ts)
		out = append(out, it)
	}
	return out, rows.Err()
}

// LastFetched reports when the cache was last refreshed, or the zero
// time if it has never been populated.
func (r *ServersRepo) LastFetched() (time.Time, error) {
	row := r.db.QueryRow(`SELECT COALESCE(MAX(fetched_at), 0) FROM servers_cache`)
	var ts int64
	if err := row.Scan(&ts); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return time.Time{}, nil
		}
		return time.Time{}, err
	}
	if ts == 0 {
		return time.Time{}, nil
	}
	return time.UnixMilli(ts), nil
}
