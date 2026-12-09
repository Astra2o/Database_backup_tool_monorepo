package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
)

// Stable machine codes the server may send in a 401 body under the
// `reason` field. The connector switches its lockout UI on these.
const (
	ReasonInvalidToken = "INVALID_TOKEN" // JWT bad / expired / sub unknown
	ReasonDeactivated  = "DEACTIVATED"   // Row exists, is_active=0, not deleted
	ReasonRevoked      = "REVOKED"       // Row soft-deleted (deleted_at IS NOT NULL)
)

// Error is a typed HTTP error returned by every endpoint helper.
// Code matches the HTTP status; Message is the cleaned, human-readable
// reason. Detail carries the upstream error code we managed to extract
// from the body (e.g. "ERR_NGROK_3200") so the UI can show it for
// troubleshooting.
//
// The Reason / ServerMessage / ServerTime fields carry the new
// structured 401 body shape (see docs/requirements/connectors) so the
// app layer can drive the lockout UI without reparsing.
type Error struct {
	Code          int    `json:"code"`
	Message       string `json:"message"`
	Detail        string `json:"detail,omitempty"`
	Reason        string `json:"reason,omitempty"`
	ServerMessage string `json:"serverMessage,omitempty"`
	ServerTime    string `json:"serverTime,omitempty"`
}

func (e *Error) Error() string {
	if e == nil {
		return ""
	}
	parts := []string{fmt.Sprintf("api: http %d", e.Code)}
	if e.Reason != "" {
		parts = append(parts, e.Reason)
	}
	if e.Message != "" {
		parts = append(parts, e.Message)
	}
	if e.Detail != "" {
		parts = append(parts, "["+e.Detail+"]")
	}
	return strings.Join(parts, ": ")
}

// IsUnauthorized is a convenience for the lifecycle layer — when the
// JWT is rejected we drop into onboarding-required state.
func IsUnauthorized(err error) bool {
	var ae *Error
	return errors.As(err, &ae) && ae.Code == http.StatusUnauthorized
}

// UnauthorizedReason returns the structured `reason` field from a 401
// body (e.g. "DEACTIVATED"). Empty string if the error is not a 401 or
// the server did not include a reason (legacy responses).
func UnauthorizedReason(err error) string {
	var ae *Error
	if errors.As(err, &ae) && ae.Code == http.StatusUnauthorized {
		return ae.Reason
	}
	return ""
}

// IsLockoutReason reports whether `reason` is one of the documented
// server-side lockout reasons. Unknown reasons are ignored so a future
// addition does not accidentally trip the lockout screen.
func IsLockoutReason(reason string) bool {
	switch reason {
	case ReasonInvalidToken, ReasonDeactivated, ReasonRevoked:
		return true
	}
	return false
}

// IsConflict (409) means "already downloaded by this connector".
// Callers should skip and call confirm if needed.
func IsConflict(err error) bool {
	var ae *Error
	return errors.As(err, &ae) && ae.Code == http.StatusConflict
}

// IsGone (410) means "backup expired / deleted by the server".
func IsGone(err error) bool {
	var ae *Error
	return errors.As(err, &ae) && ae.Code == http.StatusGone
}

// IsUnprocessable (422) is returned by /confirm on SHA mismatch.
func IsUnprocessable(err error) bool {
	var ae *Error
	return errors.As(err, &ae) && ae.Code == http.StatusUnprocessableEntity
}

// errCodeRegexp matches upstream proxy error markers in HTML/text
// bodies. ngrok prints "ERR_NGROK_3200", Cloudflare uses "Error 1016",
// Caddy / nginx put the code in the title. We capture the first one.
var errCodeRegexp = regexp.MustCompile(`(?i)\bERR[_-][A-Z0-9_]{2,}\b`)

// parseError reads a non-2xx response body and produces an Error.
// We tolerate non-JSON bodies (some upstream proxies return HTML) and
// also recognise the new structured 401 envelope:
//
//	{
//	  "error":      "Unauthorized",
//	  "reason":     "DEACTIVATED",
//	  "message":    "This collector has been deactivated …",
//	  "serverTime": "2026-06-12T11:30:00Z"
//	}
//
// Legacy bodies that only contain the `error` field still work — `Reason`
// is simply empty and the connector falls back to the generic 401
// classification.
func parseError(resp *http.Response) error {
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 8*1024))
	e := &Error{Code: resp.StatusCode}

	var payload struct {
		Error      string `json:"error"`
		Reason     string `json:"reason"`
		Message    string `json:"message"`
		ServerTime string `json:"serverTime"`
	}
	if err := json.Unmarshal(body, &payload); err == nil && (payload.Error != "" || payload.Reason != "" || payload.Message != "") {
		// Prefer the structured fields when present so the UI can
		// show a clean message; fall back to the legacy `error`
		// label otherwise.
		if payload.Message != "" {
			e.Message = strings.TrimSpace(payload.Message)
		} else if payload.Error != "" {
			e.Message = strings.TrimSpace(payload.Error)
		}
		e.Reason = strings.TrimSpace(payload.Reason)
		e.ServerMessage = strings.TrimSpace(payload.Message)
		e.ServerTime = strings.TrimSpace(payload.ServerTime)
	} else if len(body) > 0 {
		e.Message = cleanBodySnippet(string(body))
	}

	// Pull out the first ERR_xxx code we see — works for ngrok,
	// custom error pages, etc.
	if m := errCodeRegexp.FindString(string(body) + " " + e.Message); m != "" {
		e.Detail = strings.ToUpper(m)
	}
	return e
}

// cleanBodySnippet trims whitespace, collapses runs of blank lines and
// caps length so the message stays sensible inside a log line / toast.
func cleanBodySnippet(s string) string {
	s = strings.ReplaceAll(s, "\r", "")
	lines := strings.Split(s, "\n")
	out := make([]string, 0, len(lines))
	for _, l := range lines {
		l = strings.TrimSpace(l)
		if l == "" {
			continue
		}
		out = append(out, l)
	}
	joined := strings.Join(out, " — ")
	if len(joined) > 280 {
		joined = joined[:277] + "…"
	}
	return joined
}

// Classification is the structured view of an error the UI shows in
// the connection banner: a stable machine code, a category for icon
// selection, a human title, and a hint telling the operator what to
// check first.
type Classification struct {
	Code    string // stable identifier, e.g. ERR_NGROK_3200 or NETWORK_UNREACHABLE
	Reason  string // category: proxy_offline | network | auth | server | client | unknown
	Title   string // short, user-facing title
	Message string // longer detail (server-supplied if useful)
	Hint    string // what the user should try
}

// Classify maps any error returned by the API client into a stable
// classification used by the UI's connection banner. It recognises the
// ngrok offline page, common Go networking errors, and HTTP status
// families.
func Classify(err error) Classification {
	if err == nil {
		return Classification{}
	}

	// Typed API error (we already have a status code).
	var ae *Error
	if errors.As(err, &ae) {
		return classifyAPIError(ae)
	}

	// Context cancelled / deadline exceeded — not an upstream fault.
	if errors.Is(err, context.Canceled) {
		return Classification{
			Code:   "CONTEXT_CANCELED",
			Reason: "client",
			Title:  "Request cancelled",
			Hint:   "The previous request was cancelled. This is usually harmless.",
		}
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return Classification{
			Code:    "TIMEOUT",
			Reason:  "network",
			Title:   "Monitool took too long to respond",
			Hint:    "Check your internet connection. If Monitool is on a tunnel (ngrok/Cloudflare), confirm the tunnel is up.",
			Message: err.Error(),
		}
	}

	// DNS lookup failures.
	var dnsErr *net.DNSError
	if errors.As(err, &dnsErr) {
		return Classification{
			Code:    "DNS_LOOKUP_FAILED",
			Reason:  "network",
			Title:   "Monitool host could not be resolved",
			Hint:    "Verify the Monitool URL in Settings. If you use a tunnel domain (ngrok-free.dev, trycloudflare.com…), make sure the tunnel is running on the host.",
			Message: dnsErr.Error(),
		}
	}

	// Connection refused / no route / network down.
	var opErr *net.OpError
	if errors.As(err, &opErr) {
		if errors.Is(opErr.Err, os.ErrDeadlineExceeded) {
			return Classification{
				Code:    "TIMEOUT",
				Reason:  "network",
				Title:   "Monitool took too long to respond",
				Hint:    "Check your internet connection and the Monitool URL.",
				Message: opErr.Error(),
			}
		}
		return Classification{
			Code:    "NETWORK_UNREACHABLE",
			Reason:  "network",
			Title:   "Cannot reach Monitool",
			Hint:    "Check this machine's internet connection, the Monitool URL, and any firewall/VPN rules.",
			Message: opErr.Error(),
		}
	}

	// URL errors wrap nearly everything from net/http. Inspect the
	// inner error for keywords as a last-resort heuristic.
	var urlErr *url.Error
	if errors.As(err, &urlErr) {
		msg := strings.ToLower(urlErr.Error())
		switch {
		case strings.Contains(msg, "tls"), strings.Contains(msg, "x509"), strings.Contains(msg, "certificate"):
			return Classification{
				Code:    "TLS_HANDSHAKE_FAILED",
				Reason:  "network",
				Title:   "TLS handshake with Monitool failed",
				Hint:    "Check the certificate pin (Settings → Advanced) and that the Monitool URL uses https://. If using a self-signed cert, set the SHA-256 pin.",
				Message: urlErr.Error(),
			}
		case strings.Contains(msg, "no such host"):
			return Classification{
				Code:    "DNS_LOOKUP_FAILED",
				Reason:  "network",
				Title:   "Monitool host could not be resolved",
				Hint:    "Verify the Monitool URL in Settings. If you use a tunnel (ngrok/Cloudflare), make sure the tunnel is running.",
				Message: urlErr.Error(),
			}
		case strings.Contains(msg, "connection refused"):
			return Classification{
				Code:    "CONNECTION_REFUSED",
				Reason:  "network",
				Title:   "Connection refused by Monitool",
				Hint:    "Monitool is reachable but is refusing connections. Make sure the server process is running on the configured port.",
				Message: urlErr.Error(),
			}
		case strings.Contains(msg, "i/o timeout"), strings.Contains(msg, "deadline exceeded"):
			return Classification{
				Code:    "TIMEOUT",
				Reason:  "network",
				Title:   "Monitool took too long to respond",
				Hint:    "Check your network. The server may be overloaded or unreachable.",
				Message: urlErr.Error(),
			}
		}
	}

	// Fallback — unknown transport error.
	return Classification{
		Code:    "UNKNOWN_ERROR",
		Reason:  "unknown",
		Title:   "Could not reach Monitool",
		Hint:    "See the log for full details. Try Sync now after fixing the cause.",
		Message: err.Error(),
	}
}

func classifyAPIError(ae *Error) Classification {
	c := Classification{Message: ae.Message}

	// ngrok offline page is the canonical example: HTTP 404 with the
	// body containing ERR_NGROK_3200. Map any ERR_NGROK_xxxx to a
	// proxy_offline classification because that's the most common
	// cause an operator can act on.
	if ae.Detail != "" && strings.HasPrefix(ae.Detail, "ERR_NGROK") {
		c.Code = ae.Detail
		c.Reason = "proxy_offline"
		c.Title = "Monitool tunnel is offline"
		c.Hint = "The ngrok endpoint is not reachable. Start the ngrok tunnel on the Monitool host and try Sync now."
		return c
	}
	if ae.Detail != "" {
		c.Code = ae.Detail
	} else {
		c.Code = fmt.Sprintf("HTTP_%d", ae.Code)
	}

	switch {
	case ae.Code == http.StatusUnauthorized:
		c.Reason = "auth"
		c.Title = "Monitool rejected the connector token"
		c.Hint = "Re-register this connector from Settings → Reset registration to obtain a fresh token."
	case ae.Code == http.StatusForbidden:
		c.Reason = "auth"
		c.Title = "Connector not permitted by Monitool"
		c.Hint = "The token is valid but lacks permission. Check the connector status in Monitool admin."
	case ae.Code == http.StatusNotFound:
		c.Reason = "server"
		c.Title = "Monitool endpoint not found (404)"
		c.Hint = "Check the Monitool URL in Settings and that the Monitool version supports the collector API."
	case ae.Code == http.StatusTooManyRequests:
		c.Reason = "server"
		c.Title = "Rate limited by Monitool"
		c.Hint = "Increase the poll interval in Settings, or wait — the connector will back off automatically."
	case ae.Code >= 500 && ae.Code <= 599:
		c.Reason = "server"
		c.Title = fmt.Sprintf("Monitool returned an error (%d)", ae.Code)
		c.Hint = "Monitool is up but failing. Check its server logs. The connector will keep retrying."
	case ae.Code >= 400 && ae.Code <= 499:
		c.Reason = "client"
		c.Title = fmt.Sprintf("Monitool rejected the request (%d)", ae.Code)
		c.Hint = "The server understood the request but rejected it. See the log for the exact message."
	default:
		c.Reason = "unknown"
		c.Title = fmt.Sprintf("Monitool replied with HTTP %d", ae.Code)
		c.Hint = "See the log for full details."
	}
	return c
}
