package downloader

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"math/rand"
	"os"
	"path/filepath"
	"strings"
	"time"

	"go.uber.org/zap"

	"github.com/dbbackuptool/collector/internal/api"
	"github.com/dbbackuptool/collector/internal/events"
	"github.com/dbbackuptool/collector/internal/logger"
	"github.com/dbbackuptool/collector/internal/platform"
	"github.com/dbbackuptool/collector/internal/storage"
)

// errRevoked is a sentinel returned by streamOnce when the server
// answers 410 Gone. The worker treats it specially: write a history
// row with outcome=revoked, delete the queue entry, do NOT retry.
var errRevoked = errors.New("backup revoked by server")

// Internal per-claim retry parameters. These are intentionally NOT
// taken from settings — `MaxAttempts` is the lifetime cap (across
// claims) and is enforced by QueueRepo.ClaimNext. Inside a single
// claim we only retry briefly to ride out transient network blips
// mid-stream; otherwise we hand the row back to the queue with a
// backoff so the outer cycle handles it.
const (
	internalRetries     = 2
	internalRetryBackoff = 5 * time.Second
)

// worker is one in-flight download lifecycle: stream → verify → confirm
// → history. Each call to run takes ownership of a single QueueItem.
type worker struct {
	parent   *Manager
	log      logger.Logger
	settings Settings
}

func (w *worker) run(ctx context.Context, item storage.QueueItem) error {
	cctx, cancel := context.WithCancel(ctx)
	w.parent.registerInFlight(item.BackupID, cancel)
	defer w.parent.releaseInFlight(item.BackupID)
	defer cancel()

	// Pre-flight: ensure we have somewhere to put the file and enough
	// disk space. Failures here cause the row to be marked failed.
	target, err := w.targetPath(item)
	if err != nil {
		return w.markFailedWithBackoff(item, OutcomeMsg{Outcome: storage.OutcomeFailed, Msg: err.Error()})
	}
	if err := w.parent.d.Queue.SetFilePath(item.BackupID, target); err != nil {
		w.log.Warn("persist file_path failed", zap.Error(err))
	}

	partial := target + ".part"
	startedAt := time.Now()

	// Per-claim retry: tries to ride out a transient socket blip without
	// going back to the queue. Permanent errors short-circuit:
	//   * 410 Gone   → revoked path (no retry, ever)
	//   * errFatal   → failed-with-backoff
	var lastErr error
	for attempt := 1; attempt <= internalRetries; attempt++ {
		if cctx.Err() != nil {
			return cctx.Err()
		}
		err := w.streamOnce(cctx, item, partial)
		if err == nil {
			lastErr = nil
			break
		}
		if errors.Is(err, errRevoked) {
			return w.markRevoked(item, partial)
		}
		var fe *errFatal
		if errors.As(err, &fe) {
			return w.markFailedWithBackoff(item, OutcomeMsg{Outcome: storage.OutcomeFailed, Msg: fe.Error()})
		}
		lastErr = err
		w.log.Warn("download attempt failed",
			zap.Int("internalAttempt", attempt),
			zap.Int("lifetimeAttempts", item.Attempts),
			zap.Error(err))
		_ = w.parent.d.Queue.UpdateProgress(item.BackupID, currentSize(partial))

		if attempt == internalRetries {
			break
		}
		// Short, fixed backoff within a claim.
		select {
		case <-cctx.Done():
			return cctx.Err()
		case <-time.After(internalRetryBackoff + jitter(time.Second)):
		}
	}
	if lastErr != nil {
		return w.markFailedWithBackoff(item, OutcomeMsg{Outcome: storage.OutcomeFailed, Msg: lastErr.Error()})
	}

	// Verify SHA.
	_ = w.parent.d.Queue.MarkState(item.BackupID, storage.QueueVerifying, "")
	gotSHA, err := sha256File(partial)
	if err != nil {
		return w.markFailedWithBackoff(item, OutcomeMsg{Outcome: storage.OutcomeFailed, Msg: "sha read: " + err.Error()})
	}
	if !strings.EqualFold(gotSHA, item.SHA256) {
		_ = os.Remove(partial)
		return w.markFailedWithBackoff(item, OutcomeMsg{
			Outcome: storage.OutcomeSHAMismatch,
			Msg:     fmt.Sprintf("sha mismatch: got %s want %s", gotSHA, item.SHA256),
		})
	}

	// Rename .part → final.
	if err := os.Rename(partial, target); err != nil {
		return w.markFailedWithBackoff(item, OutcomeMsg{Outcome: storage.OutcomeFailed, Msg: "rename: " + err.Error()})
	}

	// Confirm; retry-until-success with hard cap.
	_ = w.parent.d.Queue.MarkState(item.BackupID, storage.QueueConfirming, "")
	if err := w.confirm(cctx, item, gotSHA, time.Since(startedAt)); err != nil {
		w.log.Warn("confirm failed", zap.Error(err))
		// Leave file on disk; we'll retry confirm on next claim/reconcile.
		return w.markFailedWithBackoff(item, OutcomeMsg{Outcome: storage.OutcomeFailed, Msg: "confirm: " + err.Error()})
	}

	// Success — write history, drop queue row, emit events.
	//
	// Retention is no longer stamped per-row at insert time. The
	// tiered retention sweep (daily / weekly Sundays / yearly monthly
	// anchors) re-evaluates every server's keep/drop set on each
	// scheduled tick; one freshly-arrived row that should never live to
	// be classified waits until the next startup sweep or manual run.
	now := time.Now()
	_, err = w.parent.d.History.Insert(storage.HistoryItem{
		BackupID:        item.BackupID,
		ServerID:        item.ServerID,
		ServerName:      item.ServerName,
		FileName:        item.FileName,
		FileSize:        item.FileSize,
		SHA256:          gotSHA,
		FilePath:        target,
		BackupCreatedAt: w.backupCreatedAtFor(item, now),
		DownloadedAt:    now,
		DurationMs:      time.Since(startedAt).Milliseconds(),
		Outcome:         storage.OutcomeSuccess,
	})
	if err != nil {
		w.log.Error("history insert failed", zap.Error(err))
	}
	if err := w.parent.d.Queue.Delete(item.BackupID); err != nil {
		w.log.Warn("queue delete failed", zap.Error(err))
	}

	w.parent.d.Bus.Emit(events.TopicDownloadDone, map[string]interface{}{
		"backupId": item.BackupID,
		"outcome":  string(storage.OutcomeSuccess),
		"sizeBytes": item.FileSize,
		"durationMs": time.Since(startedAt).Milliseconds(),
	})
	w.parent.d.Bus.Emit(events.TopicNotice, map[string]string{
		"level": "success",
		"title": "Backup downloaded",
		"body":  item.ServerName + " — " + item.FileName,
	})
	w.log.Info("download complete",
		zap.Int64("sizeBytes", item.FileSize),
		zap.Duration("duration", time.Since(startedAt)))
	return nil
}

// streamOnce performs a single attempt: open the stream with Range,
// copy to the partial file, emitting progress events.
func (w *worker) streamOnce(ctx context.Context, item storage.QueueItem, partial string) error {
	if err := platform.EnsureDir(filepath.Dir(partial)); err != nil {
		return err
	}

	existing := currentSize(partial)
	if existing >= item.FileSize {
		// Already done; nothing to stream.
		return nil
	}

	stream, err := w.parent.d.API.Download(ctx, item.BackupID, existing)
	if err != nil {
		if api.IsConflict(err) {
			// Already confirmed by us — proceed to verify+confirm.
			return nil
		}
		if api.IsGone(err) {
			// Server says the backup is gone for good. Bubble up the
			// sentinel; the run loop drops the queue row instead of
			// retrying. Without this branch we used to loop forever
			// burning CPU on 410s.
			return errRevoked
		}
		return err
	}
	defer stream.Close()

	flags := os.O_CREATE | os.O_WRONLY
	if existing > 0 {
		flags |= os.O_APPEND
	} else {
		flags |= os.O_TRUNC
	}
	f, err := os.OpenFile(partial, flags, 0o644)
	if err != nil {
		return err
	}
	defer f.Close()

	buf := make([]byte, 1024*1024)
	bytesDone := existing
	lastEmit := time.Now()
	emitEvery := 250 * time.Millisecond

	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		default:
		}
		n, rerr := stream.Body.Read(buf)
		if n > 0 {
			if _, werr := f.Write(buf[:n]); werr != nil {
				return werr
			}
			bytesDone += int64(n)
			if time.Since(lastEmit) >= emitEvery {
				w.parent.d.Bus.Emit(events.TopicDownloadProgress, map[string]interface{}{
					"backupId":  item.BackupID,
					"bytesDone": bytesDone,
					"total":     item.FileSize,
				})
				_ = w.parent.d.Queue.UpdateProgress(item.BackupID, bytesDone)
				lastEmit = time.Now()
			}
		}
		if rerr != nil {
			if errors.Is(rerr, io.EOF) {
				w.parent.d.Bus.Emit(events.TopicDownloadProgress, map[string]interface{}{
					"backupId":  item.BackupID,
					"bytesDone": bytesDone,
					"total":     item.FileSize,
				})
				_ = w.parent.d.Queue.UpdateProgress(item.BackupID, bytesDone)
				return nil
			}
			return rerr
		}
	}
}

// confirm POSTs /api/backups/confirm with bounded retries.
func (w *worker) confirm(ctx context.Context, item storage.QueueItem, sha string, dur time.Duration) error {
	req := api.ConfirmRequest{
		BackupID:           item.BackupID,
		SHA256:             sha,
		BytesDownloaded:    item.FileSize,
		DownloadDurationMs: dur.Milliseconds(),
	}
	const maxAttempts = 10
	var lastErr error
	for i := 1; i <= maxAttempts; i++ {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		resp, err := w.parent.d.API.Confirm(ctx, req)
		if err == nil {
			w.log.Info("confirmed",
				zap.Bool("fullyDistributed", resp.FullyDistributed),
				zap.Int("downloadCount", resp.DownloadCount),
				zap.Int("required", resp.RequiredDownloadCount))
			return nil
		}
		// Hard failures we shouldn't retry forever.
		if api.IsUnprocessable(err) || api.IsConflict(err) {
			return err
		}
		lastErr = err
		w.log.Warn("confirm retry", zap.Int("attempt", i), zap.Error(err))
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Duration(i) * 30 * time.Second):
		}
	}
	return lastErr
}

// OutcomeMsg pairs a history outcome with an error message; keeps the
// markFailed* call sites readable.
type OutcomeMsg struct {
	Outcome storage.HistoryOutcome
	Msg     string
}

// markFailedWithBackoff writes a history row for the failed attempt
// and stamps a `next_attempt_at` so ClaimNext won't immediately re-pick
// the row. Combined with the lifetime attempts cap in ClaimNext this
// prevents tight retry storms when the server keeps refusing.
func (w *worker) markFailedWithBackoff(item storage.QueueItem, om OutcomeMsg) error {
	delay := computeRetryBackoff(item.Attempts)
	_ = w.parent.d.Queue.FailWithBackoff(item.BackupID, om.Msg, delay)
	w.recordHistory(item, om)
	w.log.Warn("download failed; backing off",
		zap.Int("attempts", item.Attempts),
		zap.Duration("retryAfter", delay),
		zap.String("error", om.Msg))
	return fmt.Errorf("download failed: %s", om.Msg)
}

// markRevoked handles the 410 Gone path: the backup is permanently
// gone from the server, so we drop the queue row, clean any partial
// file on disk, and record a single history line. No retry — putting
// the row back into `failed` would re-enter the same 410 loop.
func (w *worker) markRevoked(item storage.QueueItem, partial string) error {
	_ = os.Remove(partial)
	if err := w.parent.d.Queue.Delete(item.BackupID); err != nil {
		w.log.Warn("revoked: queue delete failed", zap.Error(err))
	}
	w.recordHistory(item, OutcomeMsg{
		Outcome: storage.OutcomeRevoked,
		Msg:     "Backup expired or deleted by Monitool (HTTP 410)",
	})
	w.parent.d.Bus.Emit(events.TopicNotice, map[string]string{
		"level": "warning",
		"title": "Backup revoked",
		"body":  item.ServerName + " — " + item.FileName + " was deleted on Monitool before download completed.",
	})
	w.log.Info("download revoked by server", zap.Int("attempts", item.Attempts))
	return nil
}

// recordHistory writes a single history row for a non-success outcome
// and emits the matching frontend event. Shared by failed + revoked.
//
// Failed/revoked rows have no file on disk so they are ignored by the
// retention classifier — but we still mirror BackupCreatedAt for
// consistency and so the History UI shows the same "created on" column
// as success rows.
func (w *worker) recordHistory(item storage.QueueItem, om OutcomeMsg) {
	now := time.Now()
	if _, err := w.parent.d.History.Insert(storage.HistoryItem{
		BackupID:        item.BackupID,
		ServerID:        item.ServerID,
		ServerName:      item.ServerName,
		FileName:        item.FileName,
		FileSize:        item.FileSize,
		SHA256:          item.SHA256,
		BackupCreatedAt: w.backupCreatedAtFor(item, now),
		DownloadedAt:    now,
		Outcome:         om.Outcome,
		ErrorMessage:    om.Msg,
	}); err != nil {
		w.log.Warn("history insert failed", zap.Error(err))
	}
	w.parent.d.Bus.Emit(events.TopicDownloadDone, map[string]interface{}{
		"backupId": item.BackupID,
		"outcome":  string(om.Outcome),
		"error":    om.Msg,
	})
}

// backupCreatedAtFor returns the value to write to
// history.backup_created_at. The canonical source is the queue row's
// CreatedAtRemote — the timestamp the source DB stamped when the
// backup file was created, propagated via /api/collector/pending-
// backups (and SSE BACKUP_READY once the server-side patch ships).
//
// During the rollout window a queue row may be missing CreatedAtRemote
// (an SSE event without `createdAt` from an unpatched Monitool, when
// the download completed before the next 2-minute /pending-backups
// poll could refresh the row). In that one case we fall back to the
// download time and log a warning so the operator can spot it. The
// classifier then buckets that one row by its download date — same
// behaviour as the pre-tiered retention model — until the field
// repopulates on the next pass.
func (w *worker) backupCreatedAtFor(item storage.QueueItem, downloadedAt time.Time) time.Time {
	if !item.CreatedAtRemote.IsZero() {
		return item.CreatedAtRemote
	}
	w.log.Warn("history: missing CreatedAtRemote, falling back to DownloadedAt",
		zap.String("backupId", item.BackupID))
	return downloadedAt
}

// computeRetryBackoff returns an exponentially growing delay based on
// the lifetime attempts count: 30s, 60s, 120s, 240s, capped at 5 min,
// with ±10 % jitter. Combined with the attempts cap in ClaimNext this
// bounds how often any single row gets retried.
func computeRetryBackoff(attempts int) time.Duration {
	const (
		base = 30 * time.Second
		max  = 5 * time.Minute
	)
	if attempts < 1 {
		attempts = 1
	}
	d := base
	for i := 1; i < attempts && d < max; i++ {
		d *= 2
	}
	if d > max {
		d = max
	}
	j := time.Duration(rand.Int63n(int64(d / 5))) // 0..20%
	return d - (d / 10) + j                       // d ± 10%
}

// targetPath computes the destination filename for a backup, optionally
// nested under a per-server subdirectory.
func (w *worker) targetPath(item storage.QueueItem) (string, error) {
	root := w.settings.DownloadPath
	if root == "" {
		return "", errorf("downloadPath not configured")
	}
	dir := root
	if w.settings.OrganiseByServer {
		dir = filepath.Join(root, sanitizeFolder(item.ServerName))
	}
	if err := platform.EnsureDir(dir); err != nil {
		return "", err
	}
	return filepath.Join(dir, item.FileName), nil
}

func sanitizeFolder(s string) string {
	r := strings.NewReplacer(`\`, "_", "/", "_", ":", "_", "*", "_", "?", "_", "\"", "_", "<", "_", ">", "_", "|", "_")
	out := r.Replace(strings.TrimSpace(s))
	if out == "" {
		return "unknown"
	}
	return out
}

func currentSize(path string) int64 {
	st, err := os.Stat(path)
	if err != nil {
		return 0
	}
	return st.Size()
}

func sha256File(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func jitter(max time.Duration) time.Duration {
	if max <= 0 {
		return 0
	}
	return time.Duration(rand.Int63n(int64(max)))
}
