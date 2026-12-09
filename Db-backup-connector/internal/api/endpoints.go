package api

import (
	"context"
	"net/http"
)

// Register trades an activation key for a long-lived JWT. The caller
// should immediately persist the response via the secrets store and
// call Client.Update to switch the in-process token.
func (c *Client) Register(ctx context.Context, req RegisterRequest) (RegisterResponse, error) {
	var out RegisterResponse
	err := c.doJSON(ctx, http.MethodPost, "/api/collector/register", req, &out, false)
	return out, err
}

// Poll is the cheap every-2-minute call. `since` is optional and
// can be empty.
func (c *Client) Poll(ctx context.Context, since string) (PollResponse, error) {
	var out PollResponse
	path := withQuery("/api/collector/poll", map[string]string{"since": since})
	err := c.doJSON(ctx, http.MethodGet, path, nil, &out, true)
	return out, err
}

// PendingBackups returns the authoritative list. Called when /poll
// flags hasChanges == true.
func (c *Client) PendingBackups(ctx context.Context, limit int) (PendingResponse, error) {
	var out PendingResponse
	path := "/api/collector/pending-backups"
	if limit > 0 {
		path = withQuery(path, map[string]string{"limit": itoa(limit)})
	}
	err := c.doJSON(ctx, http.MethodGet, path, nil, &out, true)
	return out, err
}

// Servers returns the GUI table data. Called daily + on user refresh.
func (c *Client) Servers(ctx context.Context) (ServersResponse, error) {
	var out ServersResponse
	err := c.doJSON(ctx, http.MethodGet, "/api/collector/servers", nil, &out, true)
	return out, err
}

// PostInventory reports the full set of backup files still held on
// this connector's disk. Monitool replaces the connector's inventory
// rows with the payload (full-replace semantics).
func (c *Client) PostInventory(ctx context.Context, req InventoryRequest) (InventoryResponse, error) {
	var out InventoryResponse
	err := c.doJSON(ctx, http.MethodPost, "/api/collector/inventory", req, &out, true)
	return out, err
}

// Confirm acknowledges a successful download + SHA verification. The
// server is idempotent — safe to retry every 30s on network failure.
func (c *Client) Confirm(ctx context.Context, req ConfirmRequest) (ConfirmResponse, error) {
	var out ConfirmResponse
	err := c.doJSON(ctx, http.MethodPost, "/api/backups/confirm", req, &out, true)
	return out, err
}

func itoa(n int) string {
	// Avoid importing strconv just for one call elsewhere in this package.
	if n == 0 {
		return "0"
	}
	var buf [20]byte
	i := len(buf)
	neg := n < 0
	if neg {
		n = -n
	}
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}
