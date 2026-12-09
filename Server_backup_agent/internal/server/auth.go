package server

import (
	"crypto/subtle"
	"net/http"
	"strings"

	"server-backup-agent/internal/logger"
)

// authMiddleware rejects any request that does not present the exact
// Monitool secret as a Bearer token in the Authorization header.
//
// The comparison is constant-time to avoid leaking byte-equality timing
// information.
func authMiddleware(expectedSecret string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if expectedSecret == "" {
			http.Error(w, "agent not registered (no monitool secret configured)", http.StatusServiceUnavailable)
			return
		}

		got := strings.TrimSpace(r.Header.Get("Authorization"))
		const prefix = "Bearer "
		if !strings.HasPrefix(got, prefix) {
			logger.Warn("Unauthorized inbound request from %s (missing bearer)", r.RemoteAddr)
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}

		token := got[len(prefix):]
		if subtle.ConstantTimeCompare([]byte(token), []byte(expectedSecret)) != 1 {
			logger.Warn("Unauthorized inbound request from %s (bad bearer)", r.RemoteAddr)
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}

		next.ServeHTTP(w, r)
	})
}
