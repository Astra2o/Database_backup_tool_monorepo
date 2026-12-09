package api

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// SSEEvent is the parsed event delivered to the caller's handler.
type SSEEvent struct {
	Type string
	Data string
}

// SSEHandler is what callers implement. The discovery service maps
// events to its in-memory queue / persisted queue.
type SSEHandler interface {
	OnConnect(ev SSEConnected)
	OnBackupReady(ev SSEBackupReady)
	OnBackupRevoked(ev SSEBackupRevoked)
	OnKeepalive()
	OnUnknownEvent(eventType, data string)
	OnError(err error)
}

// StreamEvents opens a long-lived GET /api/collector/events. It blocks
// until ctx is cancelled or the connection ends. Callers wrap this in
// their own backoff loop (see services/discovery/sse.go).
//
// SSE has its own short-lived HTTP client so the normal 60s timeout
// does not kill it.
func (c *Client) StreamEvents(ctx context.Context, h SSEHandler) error {
	full, err := c.resolveURL("/api/collector/events")
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, full, nil)
	if err != nil {
		return err
	}
	cfg := c.Snapshot()
	req.Header.Set("Accept", "text/event-stream")
	req.Header.Set("Cache-Control", "no-cache")
	req.Header.Set("User-Agent", cfg.UserAgent)
	req.Header.Set("Authorization", "Bearer "+cfg.Token)

	// Use a dedicated client to avoid the default 60s timeout killing
	// long-lived responses. Keep the underlying TLS config.
	httpc := *c.httpc
	httpc.Timeout = 0
	resp, err := httpc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		perr := parseError(resp)
		c.fireUnauthorizedIfNeeded(perr)
		return perr
	}

	rd := bufio.NewReaderSize(resp.Body, 64*1024)
	var ev SSEEvent

	// Treat any line as proof of life; nudge a 90s deadline so a
	// silently-dead proxy gets killed and the caller can reconnect.
	type readResult struct {
		line string
		err  error
	}
	deadline := time.AfterFunc(90*time.Second, func() {
		_ = resp.Body.Close()
	})
	defer deadline.Stop()

	for {
		line, err := rd.ReadString('\n')
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if errors.Is(err, io.EOF) {
				return fmt.Errorf("sse: connection closed: %w", err)
			}
			h.OnError(err)
			return err
		}
		deadline.Reset(90 * time.Second)

		line = strings.TrimRight(line, "\r\n")

		// Keepalive comments — anything starting with ':'.
		if strings.HasPrefix(line, ":") {
			h.OnKeepalive()
			continue
		}

		if line == "" {
			// End of an event block — dispatch.
			dispatchEvent(ev, h)
			ev = SSEEvent{}
			continue
		}

		switch {
		case strings.HasPrefix(line, "event:"):
			ev.Type = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
		case strings.HasPrefix(line, "data:"):
			payload := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
			if ev.Data != "" {
				ev.Data += "\n"
			}
			ev.Data += payload
		}
	}
}

func dispatchEvent(ev SSEEvent, h SSEHandler) {
	if ev.Type == "" || ev.Data == "" {
		return
	}
	switch strings.ToUpper(strings.TrimSpace(ev.Type)) {
	case "CONNECTED":
		var c SSEConnected
		if err := json.Unmarshal([]byte(ev.Data), &c); err != nil {
			h.OnError(fmt.Errorf("sse: parse connected: %w", err))
			return
		}
		h.OnConnect(c)
	case "BACKUP_READY":
		b, err := parseSSEBackupReady(ev.Data)
		if err != nil {
			h.OnError(fmt.Errorf("sse: parse BACKUP_READY: %w", err))
			return
		}
		h.OnBackupReady(b)
	case "BACKUP_REVOKED":
		var b SSEBackupRevoked
		if err := json.Unmarshal([]byte(ev.Data), &b); err != nil {
			h.OnError(fmt.Errorf("sse: parse BACKUP_REVOKED: %w", err))
			return
		}
		h.OnBackupRevoked(b)
	default:
		h.OnUnknownEvent(ev.Type, ev.Data)
	}
}

// parseSSEBackupReady unmarshals BACKUP_READY payloads tolerantly.
// Older Monitool builds may omit createdAt or send null — a straight
// json.Unmarshal into time.Time would fail and the entire event would
// be dropped (previously only logged at debug level).
func parseSSEBackupReady(data string) (SSEBackupReady, error) {
	var raw struct {
		BackupID     string          `json:"backupId"`
		ServerID     int             `json:"serverId"`
		ServerName   string          `json:"serverName"`
		ProjectLabel string          `json:"projectLabel"`
		FileName     string          `json:"fileName"`
		FileSize     int64           `json:"fileSize"`
		SHA256       string          `json:"sha256"`
		Priority     string          `json:"priority"`
		CreatedAt    json.RawMessage `json:"createdAt"`
	}
	if err := json.Unmarshal([]byte(data), &raw); err != nil {
		return SSEBackupReady{}, err
	}
	ev := SSEBackupReady{
		BackupID:     raw.BackupID,
		ServerID:     raw.ServerID,
		ServerName:   raw.ServerName,
		ProjectLabel: raw.ProjectLabel,
		FileName:     raw.FileName,
		FileSize:     raw.FileSize,
		SHA256:       raw.SHA256,
		Priority:     raw.Priority,
	}
	if len(raw.CreatedAt) > 0 && string(raw.CreatedAt) != "null" {
		if err := json.Unmarshal(raw.CreatedAt, &ev.CreatedAt); err != nil {
			return SSEBackupReady{}, fmt.Errorf("createdAt: %w", err)
		}
	}
	return ev, nil
}
