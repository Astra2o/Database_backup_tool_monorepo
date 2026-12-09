// Package tlscert generates and loads the agent's self-signed TLS
// certificate. The certificate's SHA-256 fingerprint is shared with
// Monitool during registration and pinned (TOFU) for all subsequent
// outbound calls from Monitool to the agent.
package tlscert

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/pem"
	"fmt"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"strings"
	"time"

	agenterrors "server-backup-agent/internal/errors"
)

// Material holds a loaded cert/key pair plus its SHA-256 fingerprint.
type Material struct {
	CertPEMPath string
	KeyPEMPath  string
	Fingerprint string // uppercase, colon-less hex (matches what Monitool stores)
}

// GenerateOptions describes a new self-signed cert to be created.
type GenerateOptions struct {
	CertPath   string        // PEM cert output path
	KeyPath    string        // PEM key output path
	CommonName string        // X.509 CN (typically hostname)
	IPs        []string      // IP SANs (the public IP Monitool will dial)
	DNSNames   []string      // DNS SANs (optional)
	ValidFor   time.Duration // certificate validity (default 10 years)
}

// Generate creates a fresh self-signed ECDSA P-256 cert with the given
// SANs, writes the PEM-encoded cert and key to disk (mode 0600 for the
// key), and returns the SHA-256 fingerprint of the DER bytes.
//
// If a cert already exists at the requested path it is overwritten. Call
// Load if you want to reuse an existing one without regenerating.
func Generate(opts GenerateOptions) (*Material, error) {
	const op = "tlscert.Generate"

	if opts.ValidFor == 0 {
		opts.ValidFor = 10 * 365 * 24 * time.Hour
	}
	if opts.CommonName == "" {
		opts.CommonName = "ekbak"
	}

	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, agenterrors.New(agenterrors.CodeTLSGenerate, op, "failed to generate ECDSA key", err)
	}

	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		return nil, agenterrors.New(agenterrors.CodeTLSGenerate, op, "failed to generate cert serial number", err)
	}

	tmpl := &x509.Certificate{
		SerialNumber: serial,
		Subject: pkix.Name{
			CommonName:   opts.CommonName,
			Organization: []string{"ekbak"},
		},
		NotBefore:             time.Now().Add(-1 * time.Hour),
		NotAfter:              time.Now().Add(opts.ValidFor),
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
		IsCA:                  false,
	}

	for _, ip := range opts.IPs {
		ip = strings.TrimSpace(ip)
		if ip == "" {
			continue
		}
		parsed := net.ParseIP(ip)
		if parsed == nil {
			return nil, agenterrors.New(agenterrors.CodeTLSGenerate, op,
				fmt.Sprintf("invalid IP for SAN: %q", ip), nil)
		}
		tmpl.IPAddresses = append(tmpl.IPAddresses, parsed)
	}
	for _, dns := range opts.DNSNames {
		dns = strings.TrimSpace(dns)
		if dns != "" {
			tmpl.DNSNames = append(tmpl.DNSNames, dns)
		}
	}
	// Add localhost SANs so the agent can reach itself for smoke testing.
	tmpl.IPAddresses = append(tmpl.IPAddresses, net.ParseIP("127.0.0.1"), net.ParseIP("::1"))
	tmpl.DNSNames = append(tmpl.DNSNames, "localhost")

	derBytes, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	if err != nil {
		return nil, agenterrors.New(agenterrors.CodeTLSGenerate, op, "failed to create x509 certificate", err)
	}

	if err := writeCertPEM(opts.CertPath, derBytes); err != nil {
		return nil, err
	}
	if err := writeKeyPEM(opts.KeyPath, priv); err != nil {
		return nil, err
	}

	return &Material{
		CertPEMPath: opts.CertPath,
		KeyPEMPath:  opts.KeyPath,
		Fingerprint: fingerprintHex(derBytes),
	}, nil
}

// Load reads an existing cert/key pair from disk and recomputes the
// fingerprint. Returns an error wrapped with CodeTLSLoad if the files
// are missing or unreadable.
func Load(certPath, keyPath string) (*Material, error) {
	const op = "tlscert.Load"

	certPEM, err := os.ReadFile(certPath)
	if err != nil {
		return nil, agenterrors.New(agenterrors.CodeTLSLoad, op,
			fmt.Sprintf("failed to read cert file '%s'", certPath), err)
	}
	if _, err := os.ReadFile(keyPath); err != nil {
		return nil, agenterrors.New(agenterrors.CodeTLSLoad, op,
			fmt.Sprintf("failed to read key file '%s'", keyPath), err)
	}

	block, _ := pem.Decode(certPEM)
	if block == nil || block.Type != "CERTIFICATE" {
		return nil, agenterrors.New(agenterrors.CodeTLSLoad, op,
			"cert file does not contain a PEM CERTIFICATE block", nil)
	}

	return &Material{
		CertPEMPath: certPath,
		KeyPEMPath:  keyPath,
		Fingerprint: fingerprintHex(block.Bytes),
	}, nil
}

// LoadOrGenerate returns existing cert material if present, otherwise
// generates a new pair using the supplied options.
func LoadOrGenerate(opts GenerateOptions) (*Material, error) {
	if fileExists(opts.CertPath) && fileExists(opts.KeyPath) {
		return Load(opts.CertPath, opts.KeyPath)
	}
	return Generate(opts)
}

// FingerprintHex returns the uppercase, colon-less SHA-256 fingerprint of
// the DER-encoded certificate found inside a PEM file.
func FingerprintHex(certPath string) (string, error) {
	const op = "tlscert.FingerprintHex"
	pemBytes, err := os.ReadFile(certPath)
	if err != nil {
		return "", agenterrors.New(agenterrors.CodeTLSLoad, op,
			fmt.Sprintf("failed to read cert file '%s'", certPath), err)
	}
	block, _ := pem.Decode(pemBytes)
	if block == nil || block.Type != "CERTIFICATE" {
		return "", agenterrors.New(agenterrors.CodeTLSLoad, op,
			"cert file does not contain a PEM CERTIFICATE block", nil)
	}
	return fingerprintHex(block.Bytes), nil
}

// ── helpers ──────────────────────────────────────────────────────────────────

func writeCertPEM(path string, derBytes []byte) error {
	const op = "tlscert.writeCertPEM"
	if err := ensureDir(path); err != nil {
		return agenterrors.New(agenterrors.CodeTLSSave, op, "failed to create cert directory", err)
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0644)
	if err != nil {
		return agenterrors.New(agenterrors.CodeTLSSave, op,
			fmt.Sprintf("failed to open cert file '%s'", path), err)
	}
	defer f.Close()
	if err := pem.Encode(f, &pem.Block{Type: "CERTIFICATE", Bytes: derBytes}); err != nil {
		return agenterrors.New(agenterrors.CodeTLSSave, op, "failed to PEM-encode certificate", err)
	}
	return nil
}

func writeKeyPEM(path string, priv *ecdsa.PrivateKey) error {
	const op = "tlscert.writeKeyPEM"
	if err := ensureDir(path); err != nil {
		return agenterrors.New(agenterrors.CodeTLSSave, op, "failed to create key directory", err)
	}
	der, err := x509.MarshalECPrivateKey(priv)
	if err != nil {
		return agenterrors.New(agenterrors.CodeTLSSave, op, "failed to marshal EC private key", err)
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0600)
	if err != nil {
		return agenterrors.New(agenterrors.CodeTLSSave, op,
			fmt.Sprintf("failed to open key file '%s'", path), err)
	}
	defer f.Close()
	if err := pem.Encode(f, &pem.Block{Type: "EC PRIVATE KEY", Bytes: der}); err != nil {
		return agenterrors.New(agenterrors.CodeTLSSave, op, "failed to PEM-encode private key", err)
	}
	return nil
}

func ensureDir(path string) error {
	dir := filepath.Dir(path)
	if dir == "" || dir == "." {
		return nil
	}
	return os.MkdirAll(dir, 0755)
}

func fileExists(path string) bool {
	if path == "" {
		return false
	}
	_, err := os.Stat(path)
	return err == nil
}

func fingerprintHex(der []byte) string {
	sum := sha256.Sum256(der)
	return strings.ToUpper(hex.EncodeToString(sum[:]))
}
