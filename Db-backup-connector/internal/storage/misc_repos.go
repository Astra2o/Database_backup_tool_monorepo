package storage

import (
	"database/sql"
	"errors"
)

// PollStateRepo persists the small bag of cursors the discovery loop
// needs to issue a conditional /poll: the last pending hash and the
// last `lastChangeAt` value the server returned.
type PollStateRepo struct {
	db *sql.DB
}

const (
	keyPendingHash    = "pending_hash"
	keyLastChangeAt   = "last_change_at"
	keyServersFetched = "servers_fetched"
	keyLastPolledAt   = "last_polled_at"   // RFC3339 timestamp of last successful /poll
	keyLastSummary    = "last_poll_summary" // JSON blob of api.PollSummary
)

// Get returns the value for `key` or an empty string.
func (r *PollStateRepo) Get(key string) (string, error) {
	row := r.db.QueryRow(`SELECT v FROM poll_state WHERE k=?`, key)
	var v string
	switch err := row.Scan(&v); {
	case errors.Is(err, sql.ErrNoRows):
		return "", nil
	case err != nil:
		return "", err
	}
	return v, nil
}

// Put writes a value. Use the typed helpers below where possible.
func (r *PollStateRepo) Put(key, value string) error {
	_, err := r.db.Exec(`INSERT INTO poll_state (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v`, key, value)
	return err
}

func (r *PollStateRepo) PendingHash() (string, error)      { return r.Get(keyPendingHash) }
func (r *PollStateRepo) SetPendingHash(h string) error     { return r.Put(keyPendingHash, h) }
func (r *PollStateRepo) LastChangeAt() (string, error)     { return r.Get(keyLastChangeAt) }
func (r *PollStateRepo) SetLastChangeAt(ts string) error   { return r.Put(keyLastChangeAt, ts) }
func (r *PollStateRepo) ServersFetched() (string, error)   { return r.Get(keyServersFetched) }
func (r *PollStateRepo) SetServersFetched(ts string) error { return r.Put(keyServersFetched, ts) }
func (r *PollStateRepo) LastPolledAt() (string, error)     { return r.Get(keyLastPolledAt) }
func (r *PollStateRepo) SetLastPolledAt(ts string) error   { return r.Put(keyLastPolledAt, ts) }
func (r *PollStateRepo) LastSummaryJSON() (string, error)  { return r.Get(keyLastSummary) }
func (r *PollStateRepo) SetLastSummaryJSON(j string) error { return r.Put(keyLastSummary, j) }

// SettingsRepo is a generic key/value bag for non-secret runtime
// state that doesn't deserve its own table. Currently unused by
// services — present so future features (e.g. last selected UI tab)
// have a parking lot.
type SettingsRepo struct {
	db *sql.DB
}

func (r *SettingsRepo) Get(key string) (string, error) {
	row := r.db.QueryRow(`SELECT v FROM app_settings WHERE k=?`, key)
	var v string
	switch err := row.Scan(&v); {
	case errors.Is(err, sql.ErrNoRows):
		return "", nil
	case err != nil:
		return "", err
	}
	return v, nil
}

func (r *SettingsRepo) Set(key, value string) error {
	_, err := r.db.Exec(`INSERT INTO app_settings (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v`, key, value)
	return err
}
