// Package secrets provides a tiny key/value secret store that the
// connector uses to persist its JWT and collectorId. The interface is
// deliberately small (Load/Save/Clear) so the underlying mechanism can
// be swapped per OS — DPAPI on Windows, an AES-GCM-encrypted file
// elsewhere.
package secrets

import (
	"encoding/json"
)

// Credentials is the small bundle of data the connector keeps secret.
type Credentials struct {
	CollectorID    string `json:"collectorId"`
	Token          string `json:"token"`
	TokenExpiresAt string `json:"tokenExpiresAt"`
	MonitoolURL    string `json:"monitoolUrl"`
}

// Store is the abstraction service code depends on.
type Store interface {
	Load() (Credentials, bool, error)
	Save(c Credentials) error
	Clear() error
}

// jsonRoundTrip is shared between platform impls — they decide how the
// raw bytes are encrypted/decrypted on disk.
func marshal(c Credentials) ([]byte, error)   { return json.Marshal(c) }
func unmarshal(b []byte) (Credentials, error) { var c Credentials; err := json.Unmarshal(b, &c); return c, err }
