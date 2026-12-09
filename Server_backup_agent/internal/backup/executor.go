// Package backup orchestrates the full backup lifecycle:
//
//   - Phase A introduced the local engines cache and progress reporting.
//   - Phase E (this file's current shape) splits the pipeline at the
//     zip boundary. Execute drives dump → zip → sha256 → persist into
//     the local queue → POST /api/agent/backup-ready and returns.
//     RunUpload is invoked separately (by the agent's /api/v1/upload-now
//     handler) to stream the staged zip via the existing chunked
//     upload API and delete the queue entry on success.
//
// The two halves cooperate via the on-disk queue layout described in
// queue.go. Anything between the two — picking which agent gets to
// upload now, gating concurrent fleet-wide uploads, cleaning up
// silently-lost zips — lives on the Monitool side.
package backup

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"server-backup-agent/internal/api"
	"server-backup-agent/internal/config"
	agenterrors "server-backup-agent/internal/errors"
	"server-backup-agent/internal/joblog"
	"server-backup-agent/internal/logger"
	"server-backup-agent/internal/uploader"
)

// ErrBackupReadyMonitoolTransient signals that the local zip was
// successfully staged but the agent's `POST /api/agent/backup-ready`
// notification failed for a Monitool-side reason (network blip, TLS
// glitch, 4xx route rename, 5xx). The zip is left on disk and the
// joblog record is `local_ready` with `lastError.fatal=false` —
// Phase F's `GET /api/v1/jobs/{jobId}/status` reconcile pull
// recovers the job. Callers (agent.startJob) recognise this
// sentinel and release the single-flight slot WITHOUT calling
// /api/backups/fail (no false alert email).
var ErrBackupReadyMonitoolTransient = errors.New("backup-ready notification to Monitool failed; zip staged for Phase F reconcile")

// BackupConfig carries settings needed during backup execution.
type BackupConfig struct {
	TempDir   string
	ChunkSize int64

	// AgentConfig is the agent's runtime configuration. Required for
	// tool path resolution during dumps (Tier 0a saved-path
	// fast-path). Pass nil only in unit tests where the resolver
	// will fall back to LookPath.
	AgentConfig *config.Config

	// JobLog backs the Phase F reconcile pull. Optional in tests.
	// When set, Execute / RunUpload persist state transitions and
	// transient Monitool errors so `GET /api/v1/jobs/{jobId}/status`
	// can answer authoritatively even after every callback to
	// Monitool failed.
	JobLog *joblog.Store
}

// Job describes everything the executor needs to know to run a job.
type Job struct {
	JobID        string
	ScheduledFor string
	Engines      []api.EngineConfig
	// ZipPassword, when non-empty, instructs Execute to emit a
	// WinZip-AES-256 encrypted archive instead of the legacy
	// unencrypted zip. Monitool snapshots this value once per
	// dispatcher tick and includes it in the /api/v1/health trigger
	// payload; the agent never persists it.
	ZipPassword string
}

// Execute runs the local half of the Phase E backup pipeline:
//
//  1. Iterates engines, dumps each database
//  2. Compresses the dump dir into a single ZIP archive
//  3. Computes SHA-256 of the archive
//  4. Atomically stages the archive + sidecar metadata into the
//     persistent queue dir (<TempDir>/queue/<jobID>.{zip,json})
//  5. Posts `/api/agent/backup-ready` so Monitool flips the job to
//     `local_ready`
//
// The agent's `/api/v1/upload-now` handler then takes over via
// RunUpload. Execute does NOT release the single-flight job slot —
// that ownership belongs to whichever code path terminates the job
// (RunUpload on success / fail, or the caller on a pre-zip error).
//
// Progress for each phase boundary is reported through `reporter`.
// Pass NopReporter for tests.
func Execute(ctx context.Context, client *api.Client, cfg BackupConfig, job Job, reporter Reporter) error {
	const op = "backup.Execute"

	if reporter == nil {
		reporter = NopReporter{}
	}

	reporter.Report(ctx, StateConnecting, "", "verifying database connectivity", nil)

	// ── 1. Create temp workspace ─────────────────────────────────────────────
	jobDir := filepath.Join(cfg.TempDir, job.JobID)
	if err := os.MkdirAll(jobDir, 0755); err != nil {
		return agenterrors.New(agenterrors.CodeBackupTempDir, op, "failed to create job temp directory", err)
	}
	// Note: we intentionally do not `defer os.RemoveAll(jobDir)` here
	// — the staged zip will be `os.Rename`d into the queue dir before
	// this function returns. We clean jobDir up explicitly right
	// before reporting `local_ready`, which makes the order of
	// operations obvious and avoids any "did the rename happen before
	// the defer?" footgun.

	dumpDir := filepath.Join(jobDir, "dumps")
	if err := os.MkdirAll(dumpDir, 0755); err != nil {
		_ = os.RemoveAll(jobDir)
		return agenterrors.New(agenterrors.CodeBackupTempDir, op, "failed to create dumps directory", err)
	}

	// ── 2. Execute dumps for each engine ─────────────────────────────────────
	manifest := api.BackupManifest{
		Databases: []api.ManifestDatabase{},
		Failed:    []api.ManifestFailed{},
	}

	totalEngines := len(job.Engines)
	if totalEngines == 0 {
		_ = os.RemoveAll(jobDir)
		return agenterrors.New(agenterrors.CodeEngineCacheEmpty, op,
			"no engines configured for this server — push engines from Monitool first", nil)
	}

	for i, eng := range job.Engines {
		logger.Info("Processing engine %d/%d: %s (%s:%d)", i+1, totalEngines, eng.Engine, eng.Host, eng.Port)
		pct := int(float64(i) / float64(totalEngines) * 90)
		reporter.Report(ctx, StateDumping,
			fmt.Sprintf("%s@%s", eng.Engine, eng.Host),
			fmt.Sprintf("dumping engine %d of %d", i+1, totalEngines),
			Pct(pct))

		// Pre-flight validation: catches empty engine/host/port/username
		// before they reach the dump tool and produce a cryptic error.
		// Password is intentionally NOT validated — see EngineConfig.Validate.
		if err := eng.Validate(); err != nil {
			logger.Error("Skipping engine %s — invalid config: %v", eng.Label(), err)
			engineLabel := strings.ToLower(strings.TrimSpace(eng.Engine))
			if engineLabel == "" {
				engineLabel = "unknown"
			}
			manifest.Failed = append(manifest.Failed, api.ManifestFailed{
				DB:     "ALL",
				Engine: engineLabel,
				Error:  err.Error(),
			})
			continue
		}

		switch strings.ToLower(eng.Engine) {
		case "mysql":
			DumpMySQL(ctx, eng, dumpDir, &manifest, cfg.AgentConfig)
		case "postgres", "postgresql":
			DumpPostgres(ctx, eng, dumpDir, &manifest, cfg.AgentConfig)
		case "mongo", "mongodb":
			DumpMongo(ctx, eng, dumpDir, &manifest, cfg.AgentConfig)
		default:
			logger.Warn("Unsupported engine type: %s — skipping", eng.Engine)
			manifest.Failed = append(manifest.Failed, api.ManifestFailed{
				DB: "ALL", Engine: eng.Engine,
				Error: fmt.Sprintf("unsupported engine type: %s", eng.Engine),
			})
		}
	}

	// ── 3. Fail if no databases were backed up ───────────────────────────────
	if len(manifest.Databases) == 0 {
		_ = os.RemoveAll(jobDir)
		var msgs []string
		for _, f := range manifest.Failed {
			msgs = append(msgs, fmt.Sprintf("%s/%s: %s", f.Engine, f.DB, f.Error))
		}
		errMsg := "all database dumps failed"
		if len(msgs) > 0 {
			errMsg += ": " + strings.Join(msgs, "; ")
		}
		return agenterrors.New(agenterrors.CodeBackupNoData, op, errMsg, nil)
	}

	// ── 4. Compress dumps into ZIP ───────────────────────────────────────────
	reporter.Report(ctx, StateCompressing, "", "zipping dump output", Pct(92))

	zipPath := filepath.Join(jobDir, "backup.zip")
	if job.ZipPassword != "" {
		logger.Info("Compressing %d dump file(s) into AES-256 encrypted ZIP archive...", len(manifest.Databases))
	} else {
		logger.Info("Compressing %d dump file(s) into ZIP archive...", len(manifest.Databases))
	}

	if err := ZipFolder(dumpDir, zipPath, job.ZipPassword); err != nil {
		_ = os.RemoveAll(jobDir)
		return err
	}

	// ── 5. Compute SHA-256 ───────────────────────────────────────────────────
	logger.Info("Computing SHA-256 checksum...")
	sha256Hash, err := ComputeSha256(zipPath)
	if err != nil {
		_ = os.RemoveAll(jobDir)
		return err
	}
	logger.Info("SHA-256: %s", sha256Hash)

	// ── 6. Stat archive ──────────────────────────────────────────────────────
	fi, err := os.Stat(zipPath)
	if err != nil {
		_ = os.RemoveAll(jobDir)
		return agenterrors.New(agenterrors.CodeBackupZip, op, "failed to stat zip file", err)
	}
	totalSize := fi.Size()
	logger.Info("Backup archive size: %d bytes (%.2f MB)", totalSize, float64(totalSize)/(1024*1024))

	// ── 7. Stage into queue + write sidecar ──────────────────────────────────
	partial, partialReason := summarisePartial(manifest)
	meta := EntryMetadata{
		JobID:         job.JobID,
		SizeBytes:     totalSize,
		Sha256:        sha256Hash,
		DBCount:       len(manifest.Databases),
		Partial:       partial,
		PartialReason: partialReason,
		Manifest:      manifest,
		ScheduledFor:  job.ScheduledFor,
	}
	if err := WriteEntry(cfg.TempDir, job.JobID, zipPath, meta); err != nil {
		_ = os.RemoveAll(jobDir)
		return err
	}
	// The zip has been renamed into <TempDir>/queue/<jobID>.zip. Tear
	// down the scratch dump tree now that nothing inside it is needed.
	if err := os.RemoveAll(jobDir); err != nil {
		logger.Warn("Could not clean dump scratch dir %s: %v", jobDir, err)
	}

	// ── 8. Persist local_ready state in the joblog BEFORE notifying ──────────
	// Monitool. If the BackupReady call below fails with a
	// transient error (network blip / 4xx route rename / 5xx),
	// Phase F reconcile (`GET /api/v1/jobs/{jobId}/status`) needs
	// to be able to read the manifest and re-apply the transition
	// server-side. Doing this AFTER BackupReady would make Phase F
	// useless for the exact failure mode it was added for.
	if cfg.JobLog != nil {
		jlManifest := joblog.Manifest{
			SizeBytes:     totalSize,
			Sha256:        sha256Hash,
			DBCount:       len(manifest.Databases),
			Partial:       partial,
			PartialReason: partialReason,
		}
		if err := cfg.JobLog.MarkLocalReady(job.JobID, jlManifest); err != nil {
			// Best-effort — the queue dir already has the zip and
			// sidecar, so a joblog write failure is not a backup
			// failure. Just log and proceed; reconcile will 404 in
			// the worst case.
			logger.Warn("Could not persist local_ready in job log for %s: %v", job.JobID, err)
		}
	}

	// ── 9. Notify Monitool the zip is ready ──────────────────────────────────
	logger.Info("Notifying Monitool: backup ready (job=%s, size=%d, sha256=%s, partial=%v)",
		job.JobID, totalSize, sha256Hash, partial)

	resp, err := client.BackupReady(ctx, api.BackupReadyRequest{
		JobID:         job.JobID,
		SizeBytes:     totalSize,
		Sha256:        sha256Hash,
		DBCount:       len(manifest.Databases),
		Partial:       partial,
		PartialReason: partialReason,
	})
	if err != nil {
		if errors.Is(err, api.ErrBackupReadyAlreadyPast) {
			// Monitool says this job is past local_ready. The zip on
			// disk is orphaned — drop it so the queue stays clean.
			_ = DeleteEntry(cfg.TempDir, job.JobID)
			logger.Warn("Monitool rejected backup-ready for job %s — job has moved past local_ready; discarded staged zip", job.JobID)
			return err
		}
		// Phase F: BackupReady failed for a Monitool-side reason
		// (network, TLS, 4xx route rename, 5xx). Keep the zip and
		// the local_ready record on disk and return a transient
		// sentinel so the caller knows to release the slot WITHOUT
		// firing a fatal-failure email. Monitool's reconcile pull
		// will eventually fetch /api/v1/jobs/{jobId}/status, see
		// state=local_ready + manifest, and re-apply the transition.
		if cfg.JobLog != nil {
			if code, status, msg, ok := joblog.ClassifyMonitoolErr(err); ok {
				if rerr := cfg.JobLog.RecordTransientError(job.JobID,
					code, "/api/agent/backup-ready", status, msg); rerr != nil {
					logger.Warn("Could not record transient backup-ready error: %v", rerr)
				}
			}
		}
		logger.Warn("Job %s: backup-ready notification to Monitool failed (%v) — zip staged for Phase F reconcile", job.JobID, err)
		return fmt.Errorf("%w: %v", ErrBackupReadyMonitoolTransient, err)
	}

	// BackupReady succeeded — clear any stale lastError from a
	// previous attempt so the dashboard stops showing a retry
	// counter. Best-effort.
	if cfg.JobLog != nil {
		if cerr := cfg.JobLog.ClearError(job.JobID); cerr != nil {
			logger.Warn("Could not clear stale lastError after backup-ready: %v", cerr)
		}
	}

	if resp != nil && resp.QueuePosition > 0 {
		logger.Info("Backup-ready accepted; queue position %d", resp.QueuePosition)
	} else {
		logger.Info("Backup-ready accepted; waiting for /api/v1/upload-now permit")
	}

	reporter.Report(ctx, StateLocalReady, "",
		fmt.Sprintf("zip staged locally (%d bytes), waiting for upload permit", totalSize),
		Pct(100))
	return nil
}

// RunUpload streams a previously-staged zip up to Monitool using the
// existing chunked upload API. Invoked by the agent's
// /api/v1/upload-now handler after Monitool grants a permit.
//
// On success the queue entry (zip + sidecar) is deleted and the
// joblog record is moved to `done`. On failure the entry is left on
// disk so a future permit can retry without re-running the dump;
// the joblog record reflects the failure (`error_fatal` for hard
// failures, lastError-only for transient Monitool issues that
// uploader.Upload's chunk retries didn't recover from).
func RunUpload(ctx context.Context, client *api.Client, cfg BackupConfig, jobID string, reporter Reporter) error {
	const op = "backup.RunUpload"

	if reporter == nil {
		reporter = NopReporter{}
	}

	meta, zipPath, err := ReadEntry(cfg.TempDir, jobID)
	if err != nil {
		if os.IsNotExist(err) {
			return agenterrors.New(agenterrors.CodeBackupQueue, op,
				fmt.Sprintf("no staged backup found for job %s — local zip is missing", jobID), err)
		}
		return agenterrors.New(agenterrors.CodeBackupQueue, op,
			"failed to load staged backup metadata", err)
	}

	if cfg.JobLog != nil {
		if err := cfg.JobLog.MarkUploading(jobID); err != nil {
			logger.Warn("Could not mark job %s uploading in job log: %v", jobID, err)
		}
	}

	reporter.Report(ctx, StateUploading, "",
		fmt.Sprintf("upload permit received, streaming %d bytes", meta.SizeBytes),
		Pct(0))

	logger.Info("Upload permit received for job %s — starting chunked upload (size=%d, sha256=%s)",
		jobID, meta.SizeBytes, meta.Sha256)

	if err := uploader.Upload(ctx, client, uploader.UploadParams{
		JobID:     jobID,
		FilePath:  zipPath,
		TotalSize: meta.SizeBytes,
		Sha256:    meta.Sha256,
		Manifest:  meta.Manifest,
		ChunkSize: cfg.ChunkSize,
	}); err != nil {
		return err
	}

	if err := DeleteEntry(cfg.TempDir, jobID); err != nil {
		// Non-fatal — the upload finished, Monitool already has the
		// data. We just leak a few hundred MB on disk until the
		// operator clears the queue dir.
		logger.Warn("Failed to delete queue entry for job %s after successful upload: %v", jobID, err)
	}

	if cfg.JobLog != nil {
		if err := cfg.JobLog.MarkDone(jobID); err != nil {
			logger.Warn("Could not mark job %s done in job log: %v", jobID, err)
		}
	}

	reporter.Report(ctx, StateDone, "", "agent finished local work", Pct(100))
	logger.Info("Backup job %s completed successfully!", jobID)
	return nil
}

// summarisePartial inspects the manifest and decides whether the
// backup should be flagged as partial (some DBs failed but at least
// one succeeded). The reason is kept short — Monitool will show the
// full per-DB failure list on the dashboard anyway.
func summarisePartial(m api.BackupManifest) (bool, string) {
	if len(m.Failed) == 0 || len(m.Databases) == 0 {
		return false, ""
	}
	const maxShown = 3
	parts := make([]string, 0, maxShown)
	for i, f := range m.Failed {
		if i >= maxShown {
			parts = append(parts, fmt.Sprintf("... +%d more", len(m.Failed)-maxShown))
			break
		}
		parts = append(parts, fmt.Sprintf("%s/%s", f.Engine, f.DB))
	}
	return true, fmt.Sprintf("%d of %d databases failed: %s",
		len(m.Failed), len(m.Failed)+len(m.Databases), strings.Join(parts, ", "))
}
