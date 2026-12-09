// Package uploader handles chunked file uploads to the Monitool server
// with exponential backoff retry logic.
package uploader

import (
	"context"
	"fmt"
	"io"
	"math"
	"os"
	"time"

	"server-backup-agent/internal/api"
	agenterrors "server-backup-agent/internal/errors"
	"server-backup-agent/internal/logger"
)

// UploadParams contains everything needed to upload a backup archive.
type UploadParams struct {
	JobID     string
	FilePath  string
	TotalSize int64
	Sha256    string
	Manifest  api.BackupManifest
	ChunkSize int64
}

const (
	MaxChunkRetries   = 5
	BaseRetryDelay    = 1 * time.Second
	MaxRetryDelay     = 30 * time.Second
)

// Upload executes the full init → chunks → complete upload flow.
func Upload(ctx context.Context, client *api.Client, params UploadParams) error {
	const op = "uploader.Upload"

	// ── 1. Calculate chunk count ─────────────────────────────────────────────
	chunkSize := params.ChunkSize
	if chunkSize <= 0 {
		chunkSize = 10 * 1024 * 1024 // 10 MB default
	}
	totalChunks := int((params.TotalSize + chunkSize - 1) / chunkSize)
	if totalChunks == 0 {
		totalChunks = 1
	}

	// ── 2. Initialize upload session ─────────────────────────────────────────
	logger.Info("Initializing upload session (%d chunks, %d bytes)...", totalChunks, params.TotalSize)

	initResp, err := client.InitUpload(ctx, api.InitUploadRequest{
		JobID:       params.JobID,
		TotalChunks: totalChunks,
		TotalSize:   params.TotalSize,
		Sha256:      params.Sha256,
		Manifest:    params.Manifest,
	})
	if err != nil {
		return err // already wrapped by api client
	}
	uploadID := initResp.UploadID
	logger.Info("Upload session started: %s", uploadID)

	// ── 3. Open file and send chunks ─────────────────────────────────────────
	file, err := os.Open(params.FilePath)
	if err != nil {
		return agenterrors.New(agenterrors.CodeUploadRead, op, "failed to open backup file", err)
	}
	defer file.Close()

	buf := make([]byte, chunkSize)
	for i := 0; i < totalChunks; i++ {
		n, readErr := file.Read(buf)
		if readErr != nil && readErr != io.EOF {
			return agenterrors.New(agenterrors.CodeUploadRead, op,
				fmt.Sprintf("failed to read chunk %d from file", i), readErr)
		}
		if n == 0 {
			break
		}

		chunkData := make([]byte, n)
		copy(chunkData, buf[:n])

		if err := uploadChunkWithRetry(ctx, client, uploadID, i, totalChunks, chunkData); err != nil {
			return err
		}
	}

	// ── 4. Complete upload ───────────────────────────────────────────────────
	logger.Info("All %d chunks uploaded. Finalizing...", totalChunks)
	result, err := client.CompleteUpload(ctx, api.CompleteUploadRequest{
		UploadID: uploadID,
		Sha256:   params.Sha256,
		Manifest: params.Manifest,
	})
	if err != nil {
		return err // already wrapped
	}

	logger.Info("Upload complete — Backup ID: %s, File: %s, Status: %s",
		result.BackupID, result.FileName, result.Status)
	return nil
}

// uploadChunkWithRetry uploads a single chunk with exponential backoff.
func uploadChunkWithRetry(ctx context.Context, client *api.Client, uploadID string, index, total int, data []byte) error {
	const op = "uploader.uploadChunk"

	for attempt := 1; attempt <= MaxChunkRetries; attempt++ {
		logger.Info("  Uploading chunk %d/%d (attempt %d/%d, %d bytes)",
			index+1, total, attempt, MaxChunkRetries, len(data))

		err := client.UploadChunk(ctx, uploadID, index, data)
		if err == nil {
			return nil // success
		}

		// Check if retryable
		if !agenterrors.IsRetryable(err) {
			return agenterrors.New(agenterrors.CodeUploadChunk, op,
				fmt.Sprintf("chunk %d upload failed with non-retryable error", index+1), err)
		}

		if attempt == MaxChunkRetries {
			return agenterrors.New(agenterrors.CodeUploadRetry, op,
				fmt.Sprintf("chunk %d failed after %d attempts", index+1, MaxChunkRetries), err)
		}

		// Exponential backoff: 1s, 2s, 4s, 8s, 16s
		delay := time.Duration(math.Min(
			float64(BaseRetryDelay)*math.Pow(2, float64(attempt-1)),
			float64(MaxRetryDelay),
		))
		logger.Warn("  Chunk %d failed (attempt %d): %v — retrying in %v",
			index+1, attempt, err, delay)

		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(delay):
		}
	}

	return nil // unreachable
}
