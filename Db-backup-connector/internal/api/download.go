package api

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"strconv"
)

// DownloadStream is the open-response side of /api/backups/download.
// Callers stream Body into disk, observe ContentLength for progress,
// and Close() when done.
type DownloadStream struct {
	Body          io.ReadCloser
	ContentLength int64
	StatusCode    int
	SHA256        string
}

// Close closes the underlying body — wrapper so callers don't have to
// know about Body explicitly.
func (d *DownloadStream) Close() error {
	if d == nil || d.Body == nil {
		return nil
	}
	return d.Body.Close()
}

// Download issues GET /api/backups/download/{id}. `offset` >= 0 sets a
// Range header so the connector can resume a partial `.part` file.
// The returned ContentLength is the remaining bytes (i.e. it's
// `total - offset` for 206 responses), so callers can use it directly
// for progress UI.
func (c *Client) Download(ctx context.Context, backupID string, offset int64) (*DownloadStream, error) {
	if backupID == "" {
		return nil, fmt.Errorf("api: download requires backupId")
	}
	full, err := c.resolveURL("/api/backups/download/" + backupID)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, full, nil)
	if err != nil {
		return nil, err
	}
	cfg := c.Snapshot()
	req.Header.Set("User-Agent", cfg.UserAgent)
	req.Header.Set("Authorization", "Bearer "+cfg.Token)
	if offset > 0 {
		req.Header.Set("Range", "bytes="+strconv.FormatInt(offset, 10)+"-")
	}

	// Clone the shared client with a longer timeout — the default 60s
	// HTTPTimeout kills large backup streams mid-body. Same pattern as
	// SSE (sse.go), but bounded so a hung socket still fails eventually.
	httpc := *c.HTTPClient()
	httpc.Timeout = cfg.DownloadHTTPTimeout
	resp, err := httpc.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent {
		defer resp.Body.Close()
		perr := parseError(resp)
		c.fireUnauthorizedIfNeeded(perr)
		return nil, perr
	}
	return &DownloadStream{
		Body:          resp.Body,
		ContentLength: resp.ContentLength,
		StatusCode:    resp.StatusCode,
		SHA256:        resp.Header.Get("SHA256-Digest"),
	}, nil
}
