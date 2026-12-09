//go:build windows

package secrets

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"unsafe"
)

// dpapiStore seals the credentials blob with the Windows Data Protection
// API (current-user scope). The encrypted bytes are written to disk;
// only the same Windows user account on the same machine can read them
// back. No additional key management required.
type dpapiStore struct {
	path string
}

// NewStore returns a Windows DPAPI-backed implementation.
func NewStore(path string) (Store, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, fmt.Errorf("secrets: mkdir: %w", err)
	}
	return &dpapiStore{path: path}, nil
}

func (s *dpapiStore) Load() (Credentials, bool, error) {
	raw, err := os.ReadFile(s.path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return Credentials{}, false, nil
		}
		return Credentials{}, false, fmt.Errorf("secrets: read: %w", err)
	}
	plain, err := dpapiUnprotect(raw)
	if err != nil {
		return Credentials{}, false, fmt.Errorf("secrets: dpapi unprotect: %w", err)
	}
	c, err := unmarshal(plain)
	if err != nil {
		return Credentials{}, false, fmt.Errorf("secrets: parse: %w", err)
	}
	return c, true, nil
}

func (s *dpapiStore) Save(c Credentials) error {
	plain, err := marshal(c)
	if err != nil {
		return err
	}
	sealed, err := dpapiProtect(plain)
	if err != nil {
		return fmt.Errorf("secrets: dpapi protect: %w", err)
	}
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, sealed, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, s.path)
}

func (s *dpapiStore) Clear() error {
	if err := os.Remove(s.path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// --- DPAPI syscall plumbing -------------------------------------------------

var (
	crypt32              = syscall.NewLazyDLL("crypt32.dll")
	kernel32             = syscall.NewLazyDLL("kernel32.dll")
	procCryptProtect     = crypt32.NewProc("CryptProtectData")
	procCryptUnprotect   = crypt32.NewProc("CryptUnprotectData")
	procLocalFree        = kernel32.NewProc("LocalFree")
)

type dataBlob struct {
	cbData uint32
	pbData *byte
}

func newBlob(b []byte) *dataBlob {
	if len(b) == 0 {
		return &dataBlob{}
	}
	return &dataBlob{cbData: uint32(len(b)), pbData: &b[0]}
}

func (b *dataBlob) bytes() []byte {
	out := make([]byte, b.cbData)
	pp := unsafe.Pointer(b.pbData)
	for i := uint32(0); i < b.cbData; i++ {
		out[i] = *(*byte)(unsafe.Pointer(uintptr(pp) + uintptr(i)))
	}
	return out
}

const cryptProtectUIForbidden = 0x1

func dpapiProtect(in []byte) ([]byte, error) {
	var out dataBlob
	r, _, err := procCryptProtect.Call(
		uintptr(unsafe.Pointer(newBlob(in))),
		0,
		0,
		0,
		0,
		cryptProtectUIForbidden,
		uintptr(unsafe.Pointer(&out)),
	)
	if r == 0 {
		return nil, err
	}
	defer procLocalFree.Call(uintptr(unsafe.Pointer(out.pbData)))
	return out.bytes(), nil
}

func dpapiUnprotect(in []byte) ([]byte, error) {
	var out dataBlob
	r, _, err := procCryptUnprotect.Call(
		uintptr(unsafe.Pointer(newBlob(in))),
		0,
		0,
		0,
		0,
		cryptProtectUIForbidden,
		uintptr(unsafe.Pointer(&out)),
	)
	if r == 0 {
		return nil, err
	}
	defer procLocalFree.Call(uintptr(unsafe.Pointer(out.pbData)))
	return out.bytes(), nil
}
