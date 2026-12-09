package api

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// Config describes how the client should talk to Monitool. All fields
// except BaseURL can be mutated at runtime via Update; the client uses
// an internal RWMutex so callers can swap the JWT after a re-register
// without rebuilding everything.
type Config struct {
	BaseURL       string
	Token         string
	CollectorID   string
	UserAgent     string
	CertPinSHA256 string // hex-encoded SHA-256 of the server cert (optional)
	HTTPTimeout   time.Duration // JSON endpoints; default 60s
	// DownloadHTTPTimeout caps a single streaming GET (headers + full
	// body for one Range attempt). Large backups can take many minutes;
	// keep this separate from HTTPTimeout so /poll and /confirm stay snappy.
	DownloadHTTPTimeout time.Duration // default 10m
}

// UnauthorizedHook is invoked whenever the server replies 401 with a
// structured `reason` field (INVALID_TOKEN, DEACTIVATED, REVOKED). The
// app layer wires this to its lockout machinery so it can stop
// services, persist the state, and route the UI to the lockout page.
//
// The hook fires from any code path that performs an authenticated
// request — JSON endpoints, the streaming download, and the SSE
// connection. Implementations must be cheap and non-blocking; do the
// real work on another goroutine.
type UnauthorizedHook func(reason, message, serverTime string)

// Client is the HTTP front door. SSE has its own dedicated client
// (sse.go) but reuses the same base URL + token plumbing.
type Client struct {
	mu  sync.RWMutex
	cfg Config

	httpc *http.Client

	hookMu      sync.RWMutex
	unauthHook  UnauthorizedHook
}

// New constructs a Client with sensible HTTP defaults: 60s overall
// timeout, keep-alives on, optional cert pinning.
func New(cfg Config) (*Client, error) {
	if cfg.HTTPTimeout == 0 {
		cfg.HTTPTimeout = 60 * time.Second
	}
	if cfg.DownloadHTTPTimeout == 0 {
		cfg.DownloadHTTPTimeout = 10 * time.Minute
	}
	if cfg.UserAgent == "" {
		cfg.UserAgent = "DbBackupCollector/0.1"
	}
	httpc, err := newHTTPClient(cfg)
	if err != nil {
		return nil, err
	}
	return &Client{cfg: cfg, httpc: httpc}, nil
}

// Update swaps mutable fields (token, URL, cert pin). It's safe to
// call from any goroutine; in-flight requests use the snapshot they
// captured at start.
func (c *Client) Update(mutate func(cfg *Config)) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	mutate(&c.cfg)
	httpc, err := newHTTPClient(c.cfg)
	if err != nil {
		return err
	}
	c.httpc = httpc
	return nil
}

// Snapshot returns a copy of the current config (used by SSE client).
func (c *Client) Snapshot() Config {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.cfg
}

// HTTPClient exposes the underlying *http.Client so the streaming
// download endpoint can attach its own Range header without going
// through doJSON.
func (c *Client) HTTPClient() *http.Client {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.httpc
}

// SetUnauthorizedHook installs the lockout callback. Pass nil to
// unregister. Safe for concurrent use.
func (c *Client) SetUnauthorizedHook(h UnauthorizedHook) {
	c.hookMu.Lock()
	c.unauthHook = h
	c.hookMu.Unlock()
}

// fireUnauthorizedIfNeeded inspects an error returned by any request
// path and invokes the registered hook when the server included a
// structured `reason` in the 401 body. Unknown reasons are ignored.
func (c *Client) fireUnauthorizedIfNeeded(err error) {
	if err == nil {
		return
	}
	var ae *Error
	if !errors.As(err, &ae) || ae.Code != http.StatusUnauthorized {
		return
	}
	if !IsLockoutReason(ae.Reason) {
		return
	}
	c.hookMu.RLock()
	h := c.unauthHook
	c.hookMu.RUnlock()
	if h == nil {
		return
	}
	// Run in its own goroutine — callers shouldn't be blocked by
	// whatever the app layer decides to do (stop services, write
	// files, emit Wails events, …).
	go h(ae.Reason, ae.ServerMessage, ae.ServerTime)
}

func newHTTPClient(cfg Config) (*http.Client, error) {
	tlsCfg := &tls.Config{MinVersion: tls.VersionTLS12}

	if cfg.CertPinSHA256 != "" {
		pin, err := hex.DecodeString(strings.ToLower(cfg.CertPinSHA256))
		if err != nil {
			return nil, fmt.Errorf("invalid certPinSha256: %w", err)
		}
		tlsCfg.InsecureSkipVerify = true // we do our own verification below
		tlsCfg.VerifyPeerCertificate = func(rawCerts [][]byte, _ [][]*x509.Certificate) error {
			for _, raw := range rawCerts {
				sum := sha256.Sum256(raw)
				if bytes.Equal(sum[:], pin) {
					return nil
				}
			}
			return fmt.Errorf("certificate pin mismatch")
		}
	}

	return &http.Client{
		Timeout: cfg.HTTPTimeout,
		Transport: &http.Transport{
			TLSClientConfig:       tlsCfg,
			ResponseHeaderTimeout: 30 * time.Second,
			IdleConnTimeout:       90 * time.Second,
			MaxIdleConnsPerHost:   4,
			ForceAttemptHTTP2:     true,
		},
	}, nil
}

// resolveURL joins the configured BaseURL with a relative API path,
// preserving any path prefix the operator entered (e.g. https://x/api).
func (c *Client) resolveURL(rel string) (string, error) {
	cfg := c.Snapshot()
	base := strings.TrimRight(cfg.BaseURL, "/")
	if base == "" {
		return "", fmt.Errorf("api: BaseURL not configured")
	}
	if !strings.HasPrefix(rel, "/") {
		rel = "/" + rel
	}
	u, err := url.Parse(base + rel)
	if err != nil {
		return "", err
	}
	return u.String(), nil
}

// doJSON is the workhorse for plain JSON-in/JSON-out endpoints. It
// adds auth + UA, handles JSON marshalling, and converts non-2xx into
// a typed *Error.
func (c *Client) doJSON(ctx context.Context, method, path string, body interface{}, out interface{}, withAuth bool) error {
	full, err := c.resolveURL(path)
	if err != nil {
		return err
	}
	var rd io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return err
		}
		rd = bytes.NewReader(raw)
	}

	req, err := http.NewRequestWithContext(ctx, method, full, rd)
	if err != nil {
		return err
	}
	cfg := c.Snapshot()
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", cfg.UserAgent)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if withAuth {
		if cfg.Token == "" {
			return fmt.Errorf("api: missing token for %s %s", method, path)
		}
		req.Header.Set("Authorization", "Bearer "+cfg.Token)
	}

	resp, err := c.httpc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		perr := parseError(resp)
		c.fireUnauthorizedIfNeeded(perr)
		return perr
	}
	if out == nil {
		_, _ = io.Copy(io.Discard, resp.Body)
		return nil
	}
	return json.NewDecoder(resp.Body).Decode(out)
}

// withQuery adds query params to a path; tiny helper to keep the
// per-endpoint files readable.
func withQuery(path string, q map[string]string) string {
	if len(q) == 0 {
		return path
	}
	vals := url.Values{}
	for k, v := range q {
		if v == "" {
			continue
		}
		vals.Set(k, v)
	}
	if encoded := vals.Encode(); encoded != "" {
		return path + "?" + encoded
	}
	return path
}
