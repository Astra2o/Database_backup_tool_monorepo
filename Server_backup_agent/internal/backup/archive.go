// Package backup provides database dump execution, ZIP compression, and SHA-256 hashing.
package backup

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	zipfork "github.com/yeka/zip"

	agenterrors "server-backup-agent/internal/errors"
)

// preCompressedExts lists file extensions whose contents are already
// compressed by the dump tool itself (MySQL .sql.gz via our own
// gzip stream, Postgres -Fc .dump, mongodump --gzip --archive). For
// these we skip DEFLATE inside the zip — re-compressing already-
// compressed data wastes CPU and produces a marginally LARGER output.
var preCompressedExts = map[string]struct{}{
	".gz":      {},
	".dump":    {}, // pg_dump -Fc (custom format, gzip-compressed inside)
	".archive": {}, // mongodump --gzip --archive=...
}

func zipMethodFor(name string) uint16 {
	ext := strings.ToLower(filepath.Ext(name))
	if _, ok := preCompressedExts[ext]; ok {
		return zipfork.Store
	}
	return zipfork.Deflate
}

// Zip-password validation bounds. Mirrors the contract Monitool
// enforces server-side (Settings → Backup Security): plaintext
// printable ASCII, 8–128 chars. Validating here too gives the agent
// a safety net so a bad payload short-circuits the dump before any
// DB connections are opened.
const (
	minZipPasswordLen = 8
	maxZipPasswordLen = 128
)

// ValidateZipPassword reports whether the given password is acceptable
// for use with ZipFolder. An empty string is treated as "no password"
// and is always valid (callers fall back to the legacy unencrypted
// archive). Non-empty passwords must be 8–128 bytes of printable
// ASCII (0x20–0x7E).
func ValidateZipPassword(password string) error {
	const op = "backup.ValidateZipPassword"

	if password == "" {
		return nil
	}
	if len(password) < minZipPasswordLen {
		return agenterrors.New(agenterrors.CodeBackupZip, op,
			fmt.Sprintf("zip password must be at least %d characters", minZipPasswordLen), nil)
	}
	if len(password) > maxZipPasswordLen {
		return agenterrors.New(agenterrors.CodeBackupZip, op,
			fmt.Sprintf("zip password must be at most %d characters", maxZipPasswordLen), nil)
	}
	for i := 0; i < len(password); i++ {
		b := password[i]
		if b < 0x20 || b > 0x7E {
			return agenterrors.New(agenterrors.CodeBackupZip, op,
				"zip password must contain only printable ASCII characters", nil)
		}
	}
	return nil
}

// ZipFolder compresses all files in sourceDir into a single ZIP archive
// at zipPath.
//
// If password is non-empty, every entry is encrypted using WinZip
// AES-256 (zip-standard, opens in 7-Zip / WinRAR / `unzip` ≥ 6.0 with
// `-P`). The password must already have passed ValidateZipPassword.
// When password is empty the archive is written unencrypted (legacy
// behaviour).
func ZipFolder(sourceDir, zipPath, password string) error {
	const op = "backup.ZipFolder"

	archive, err := os.Create(zipPath)
	if err != nil {
		return agenterrors.New(agenterrors.CodeBackupZip, op, "failed to create zip file", err)
	}
	defer archive.Close()

	zipWriter := zipfork.NewWriter(archive)
	defer zipWriter.Close()

	err = filepath.Walk(sourceDir, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if info.IsDir() {
			return nil
		}

		relPath, err := filepath.Rel(sourceDir, path)
		if err != nil {
			return err
		}
		relPath = filepath.ToSlash(relPath)

		header, err := zipfork.FileInfoHeader(info)
		if err != nil {
			return err
		}
		header.Name = relPath
		header.Method = zipMethodFor(relPath)
		if password != "" {
			header.SetPassword(password)
			header.SetEncryptionMethod(zipfork.AES256Encryption)
		}

		writer, err := zipWriter.CreateHeader(header)
		if err != nil {
			return err
		}

		file, err := os.Open(path)
		if err != nil {
			return err
		}
		defer file.Close()

		_, err = io.Copy(writer, file)
		return err
	})

	if err != nil {
		return agenterrors.New(agenterrors.CodeBackupZip, op, "failed to add files to zip", err)
	}

	return nil
}

// ComputeSha256 calculates the SHA-256 hash of a file, returning the lowercase hex string.
func ComputeSha256(filePath string) (string, error) {
	const op = "backup.ComputeSha256"

	file, err := os.Open(filePath)
	if err != nil {
		return "", agenterrors.New(agenterrors.CodeBackupHash, op, "failed to open file for hashing", err)
	}
	defer file.Close()

	hash := sha256.New()
	if _, err := io.Copy(hash, file); err != nil {
		return "", agenterrors.New(agenterrors.CodeBackupHash, op, "failed to compute hash", err)
	}

	return hex.EncodeToString(hash.Sum(nil)), nil
}
