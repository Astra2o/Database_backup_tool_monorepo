//go:build !windows

package secrets

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

// aesStore is the fallback implementation for non-Windows builds.
// It derives a key from the user account name + machine hostname and
// wraps the credentials blob with AES-GCM. Not as strong as DPAPI but
// good enough for dev and for the macOS/Linux variants that ship for
// internal testing.
type aesStore struct {
	path string
	key  []byte
}

// NewStore returns an AES-GCM backed implementation.
func NewStore(path string) (Store, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, fmt.Errorf("secrets: mkdir: %w", err)
	}
	host, _ := os.Hostname()
	user := os.Getenv("USER")
	if user == "" {
		user = os.Getenv("USERNAME")
	}
	key := sha256.Sum256([]byte("dbbackup-collector|" + user + "|" + host))
	return &aesStore{path: path, key: key[:]}, nil
}

func (s *aesStore) Load() (Credentials, bool, error) {
	raw, err := os.ReadFile(s.path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return Credentials{}, false, nil
		}
		return Credentials{}, false, err
	}
	block, err := aes.NewCipher(s.key)
	if err != nil {
		return Credentials{}, false, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return Credentials{}, false, err
	}
	if len(raw) < gcm.NonceSize() {
		return Credentials{}, false, errors.New("secrets: file too short")
	}
	nonce, ct := raw[:gcm.NonceSize()], raw[gcm.NonceSize():]
	plain, err := gcm.Open(nil, nonce, ct, nil)
	if err != nil {
		return Credentials{}, false, fmt.Errorf("secrets: decrypt: %w", err)
	}
	c, err := unmarshal(plain)
	if err != nil {
		return Credentials{}, false, err
	}
	return c, true, nil
}

func (s *aesStore) Save(c Credentials) error {
	plain, err := marshal(c)
	if err != nil {
		return err
	}
	block, err := aes.NewCipher(s.key)
	if err != nil {
		return err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return err
	}
	ct := gcm.Seal(nonce, nonce, plain, nil)
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, ct, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, s.path)
}

func (s *aesStore) Clear() error {
	if err := os.Remove(s.path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}
