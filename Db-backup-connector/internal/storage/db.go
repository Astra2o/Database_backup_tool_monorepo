package storage

import (
	"database/sql"
	"errors"
	"fmt"

	_ "modernc.org/sqlite"
)

// DB wraps *sql.DB plus a fresh handle to each repository. Service
// code receives a *DB once and pulls the repositories it needs.
type DB struct {
	conn *sql.DB

	Queue     *QueueRepo
	History   *HistoryRepo
	Servers   *ServersRepo
	Overrides *OverridesRepo
	Poll      *PollStateRepo
	Settings  *SettingsRepo
}

// Open opens the SQLite file at `path`, configures pragmas suited to
// an embedded write-heavy workload, runs migrations, and returns a
// ready-to-use DB.
func Open(path string) (*DB, error) {
	// modernc.org/sqlite accepts URI parameters via the standard SQLite
	// DSN format; we tune for an embedded write-heavy workload.
	dsn := fmt.Sprintf("file:%s?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_pragma=synchronous(NORMAL)&_pragma=foreign_keys(on)", path)
	conn, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("storage: open %s: %w", path, err)
	}

	conn.SetMaxOpenConns(1) // SQLite — one writer; reads are still allowed by WAL
	if err := conn.Ping(); err != nil {
		_ = conn.Close()
		return nil, err
	}

	if err := migrate(conn); err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("storage: migrate: %w", err)
	}

	db := &DB{conn: conn}
	db.Queue = &QueueRepo{db: conn}
	db.History = &HistoryRepo{db: conn}
	db.Servers = &ServersRepo{db: conn}
	db.Overrides = &OverridesRepo{db: conn}
	db.Poll = &PollStateRepo{db: conn}
	db.Settings = &SettingsRepo{db: conn}
	return db, nil
}

// Close releases the underlying connection.
func (d *DB) Close() error {
	if d == nil || d.conn == nil {
		return nil
	}
	return d.conn.Close()
}

// Vacuum rewrites the SQLite database file to reclaim space freed by
// row deletes. With MaxOpenConns(1) this is serialised against every
// other writer, briefly blocking history/queue updates while it runs —
// expect under a second on a few MB. Called weekly by the retention
// service so the file does not grow unbounded over months of use.
//
// VACUUM cannot run inside a transaction, so we issue it as a bare
// statement on the underlying connection.
func (d *DB) Vacuum() error {
	if d == nil || d.conn == nil {
		return nil
	}
	_, err := d.conn.Exec(`VACUUM`)
	return err
}

// ErrNotFound is returned by repositories when a key is missing.
var ErrNotFound = errors.New("storage: not found")
