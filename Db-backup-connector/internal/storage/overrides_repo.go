package storage

import (
	"database/sql"
	"errors"
	"time"
)

// OverridesRepo owns per-server settings that override the connector's
// global defaults — currently retention days and (rarely) priority.
// Operators tweak these from the Servers screen.
type OverridesRepo struct {
	db *sql.DB
}

// Upsert writes or updates a single override row.
func (r *OverridesRepo) Upsert(o ServerOverride) error {
	var retention sql.NullInt64
	if o.RetentionDays != nil {
		retention = sql.NullInt64{Int64: int64(*o.RetentionDays), Valid: true}
	}
	var priority sql.NullString
	if o.PriorityOverride != nil {
		priority = sql.NullString{String: string(*o.PriorityOverride), Valid: true}
	}
	_, err := r.db.Exec(`
		INSERT INTO server_overrides (server_id, server_name, retention_days, priority_override, notes, updated_at)
		VALUES (?,?,?,?,?,?)
		ON CONFLICT(server_id) DO UPDATE SET
		  server_name = excluded.server_name,
		  retention_days = excluded.retention_days,
		  priority_override = excluded.priority_override,
		  notes = excluded.notes,
		  updated_at = excluded.updated_at`,
		o.ServerID, o.ServerName, retention, priority, o.Notes, time.Now().UnixMilli(),
	)
	return err
}

// Delete removes the override for one server (revert to global defaults).
func (r *OverridesRepo) Delete(serverID int) error {
	_, err := r.db.Exec(`DELETE FROM server_overrides WHERE server_id=?`, serverID)
	return err
}

// Get returns the override row for one server, or ErrNotFound.
func (r *OverridesRepo) Get(serverID int) (ServerOverride, error) {
	row := r.db.QueryRow(`SELECT server_id, server_name, retention_days, priority_override, notes, updated_at FROM server_overrides WHERE server_id=?`, serverID)
	o, err := scanOverrideRow(row.Scan)
	if errors.Is(err, sql.ErrNoRows) {
		return ServerOverride{}, ErrNotFound
	}
	return o, err
}

// All returns every override row.
func (r *OverridesRepo) All() ([]ServerOverride, error) {
	rows, err := r.db.Query(`SELECT server_id, server_name, retention_days, priority_override, notes, updated_at FROM server_overrides ORDER BY server_id ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]ServerOverride, 0)
	for rows.Next() {
		o, err := scanOverrideRow(rows.Scan)
		if err != nil {
			return nil, err
		}
		out = append(out, o)
	}
	return out, rows.Err()
}

// EffectiveRetentionDays returns the per-server retention for `serverID`,
// falling back to `defaultDays` when no override row exists or its
// retention column is NULL.
func (r *OverridesRepo) EffectiveRetentionDays(serverID, defaultDays int) (int, error) {
	row := r.db.QueryRow(`SELECT retention_days FROM server_overrides WHERE server_id=?`, serverID)
	var rd sql.NullInt64
	switch err := row.Scan(&rd); {
	case errors.Is(err, sql.ErrNoRows):
		return defaultDays, nil
	case err != nil:
		return 0, err
	}
	if !rd.Valid {
		return defaultDays, nil
	}
	return int(rd.Int64), nil
}

// EffectivePriority returns the per-server priority override (if any),
// falling back to `defaultPriority`.
func (r *OverridesRepo) EffectivePriority(serverID int, defaultPriority Priority) (Priority, error) {
	row := r.db.QueryRow(`SELECT priority_override FROM server_overrides WHERE server_id=?`, serverID)
	var p sql.NullString
	switch err := row.Scan(&p); {
	case errors.Is(err, sql.ErrNoRows):
		return defaultPriority, nil
	case err != nil:
		return "", err
	}
	if !p.Valid || p.String == "" {
		return defaultPriority, nil
	}
	return Priority(p.String), nil
}

func scanOverrideRow(scan scanner) (ServerOverride, error) {
	var (
		o         ServerOverride
		retention sql.NullInt64
		priority  sql.NullString
		updatedAt int64
	)
	if err := scan(&o.ServerID, &o.ServerName, &retention, &priority, &o.Notes, &updatedAt); err != nil {
		return ServerOverride{}, err
	}
	if retention.Valid {
		v := int(retention.Int64)
		o.RetentionDays = &v
	}
	if priority.Valid && priority.String != "" {
		p := Priority(priority.String)
		o.PriorityOverride = &p
	}
	o.UpdatedAt = time.UnixMilli(updatedAt)
	return o, nil
}
