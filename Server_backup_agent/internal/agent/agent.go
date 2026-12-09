// Package agent implements the agent lifecycle: registration, HTTPS
// server boot, engines cache seeding, reconnect notification, and
// graceful shutdown.
//
// The legacy polling loop is gone in Phase A — backups are now triggered
// exclusively by Monitool's `POST /api/v1/health { takeBackup: true }`
// call, which lands on the agent's own HTTPS server.
package agent

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"

	"server-backup-agent/internal/api"
	"server-backup-agent/internal/backup"
	"server-backup-agent/internal/config"
	"server-backup-agent/internal/enginecache"
	agenterrors "server-backup-agent/internal/errors"
	"server-backup-agent/internal/jobctl"
	"server-backup-agent/internal/joblog"
	"server-backup-agent/internal/logger"
	"server-backup-agent/internal/server"
)

// Version is set by main at startup so the agent can record it in the
// runtime state file (visible via `status`) and in /api/v1/health
// responses.
var Version = "dev"

// Agent owns the in-process state of a running agent.
type Agent struct {
	cfg     *config.Config
	cfgPath string

	client      *api.Client
	engineCache *enginecache.Cache
	jobCtl      *jobctl.Controller
	jobLog      *joblog.Store
	server      *server.Server

	wg     sync.WaitGroup
	stopCh chan struct{}
}

// RunOrRegisterInteractively is the entrypoint used by `run` and
// `run -bg`. If the agent has no token / secret yet, it triggers the
// interactive registration flow before starting.
//
// On systemd-managed hosts, this refuses any invocation that did NOT
// come from systemd itself — a user typing `ekbak run` (or
// `sudo ekbak run`) by accident would otherwise spawn a parallel
// unmanaged process fighting the supervised service for port 8443.
// IsSystemdManagedInvocation() probes several env vars + PPID so the
// detection works on every systemd version we support, including the
// ancient v219 on CentOS 7 / RHEL 7 that pre-dates INVOCATION_ID.
func RunOrRegisterInteractively(cfg *config.Config, cfgPath string) error {
	const op = "agent.RunOrRegisterInteractively"

	if IsSystemd() && !IsSystemdManagedInvocation() {
		return agenterrors.New(agenterrors.CodeAgentStart, op,
			"this host runs ekbak as a systemd service — use "+
				"'sudo systemctl start ekbak' to launch it (the 'sudo ekbak' "+
				"form fails on distros whose sudoers secure_path omits "+
				"/usr/local/bin). Running 'ekbak run' directly would create "+
				"an orphan process outside systemd's supervision and fight "+
				"the supervised service for port "+fmt.Sprintf("%d", cfg.ListenPort), nil)
	}

	if !cfg.HasToken() || !cfg.HasMonitoolSecret() {
		fmt.Println()
		logger.Info("Agent not registered. Starting interactive registration...")
		if err := Register(cfg, cfgPath, "", ""); err != nil {
			return err
		}

		reloaded, err := config.Load(cfgPath)
		if err != nil {
			return agenterrors.New(agenterrors.CodeConfigLoad, op,
				"failed to reload config after registration", err)
		}
		*cfg = *reloaded
	}

	if err := cfg.Validate(); err != nil {
		return err
	}

	a, err := newAgent(cfg, cfgPath)
	if err != nil {
		return err
	}
	return a.Run()
}

// newAgent wires up the agent's runtime dependencies. Loads the token,
// monitool secret, and engines cache from disk; constructs the HTTPS
// server but does not start anything yet.
func newAgent(cfg *config.Config, cfgPath string) (*Agent, error) {
	const op = "agent.newAgent"

	token, err := cfg.LoadToken()
	if err != nil {
		return nil, err
	}
	secret, err := cfg.LoadMonitoolSecret()
	if err != nil {
		return nil, err
	}

	client := api.NewClient(cfg.MonitoolURL, token)
	cache := enginecache.New(cfg.EnginesCacheFile)
	if err := cache.Load(); err != nil {
		// Non-fatal — log and continue; we'll fetch fresh from Monitool.
		logger.Warn("Failed to load engines cache: %v", err)
	}
	jc := jobctl.New()

	// Phase F — durable job log under <TempBackupDir>/jobs/. The
	// store backs `GET /api/v1/jobs/{jobId}/status`, which Monitool
	// pulls every 5 minutes for stuck-`claimed` rows. A failure to
	// initialise the store is a hard error: without it, every Phase
	// F reconciliation pull would 503 and Monitool would never
	// recover from a redeploy that broke the callback URL.
	jl, err := joblog.New(cfg.TempBackupDir)
	if err != nil {
		return nil, agenterrors.New(agenterrors.CodeAgentStart, op,
			"failed to initialise Phase F job log", err)
	}

	a := &Agent{
		cfg:         cfg,
		cfgPath:     cfgPath,
		client:      client,
		engineCache: cache,
		jobCtl:      jc,
		jobLog:      jl,
		stopCh:      make(chan struct{}),
	}

	srv := server.New(server.Options{
		ListenAddr:     cfg.ListenAddr,
		ListenPort:     cfg.ListenPort,
		CertFile:       cfg.TLSCertFile,
		KeyFile:        cfg.TLSKeyFile,
		MonitoolSecret: secret,
		Version:        Version,
		JobCtl:         jc,
		EngineCache:    cache,
		Config:         cfg,
		JobLog:         jl,
		StartJob:       a.startJob,
		StartUpload:    a.startUpload,
	})
	a.server = srv

	return a, nil
}

// Run starts the HTTPS server, seeds the engines cache, calls reconnect,
// and blocks until a shutdown signal arrives.
func (a *Agent) Run() error {
	a.logBanner()

	if err := WriteState(a.cfg, a.cfgPath, Version); err != nil {
		logger.Warn("Could not write agent state file: %v", err)
	}
	defer RemoveState(a.cfg)

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)

	// ── Start HTTPS server in background ─────────────────────────────────────
	serverErrCh := make(chan error, 1)
	go func() {
		serverErrCh <- a.server.Run()
	}()

	// Root context for background goroutines. Cancelled either when a
	// shutdown signal arrives or when the HTTPS server dies early — that
	// way the bootstrap goroutine (engines fetch + reconnect) does not
	// keep the process alive for several extra seconds after a fatal
	// startup error like "address already in use".
	bgCtx, cancelBg := context.WithCancel(context.Background())
	defer cancelBg()
	go func() {
		<-a.stopCh
		cancelBg()
	}()

	// ── Seed engines cache + post reconnect (best-effort) ────────────────────
	a.wg.Add(1)
	go func() {
		defer a.wg.Done()
		a.bootstrapBackgroundTasks(bgCtx)
	}()

	// ── Periodic Phase F job-log prune ───────────────────────────────────────
	// Drops terminal-state records once they cross the 24 h
	// retention floor. Strictly cosmetic (Monitool's reconcile cron
	// only polls rows whose `created_at >= NOW() - 24 HOUR`), but
	// keeps the on-disk dir from growing unbounded on busy hosts.
	a.wg.Add(1)
	go func() {
		defer a.wg.Done()
		a.runJobLogPruneLoop(bgCtx)
	}()

	select {
	case sig := <-sigCh:
		logger.Info("Received signal: %v — initiating graceful shutdown...", sig)
	case err := <-serverErrCh:
		if err != nil {
			logger.Error("HTTPS server exited with error: %v", err)
			close(a.stopCh)
			a.wg.Wait()
			return err
		}
	}

	close(a.stopCh)

	// Shut server down first (stops accepting new triggers).
	if err := a.server.Shutdown(10 * time.Second); err != nil {
		logger.Warn("Server shutdown error: %v", err)
	}

	// Wait for active backup goroutines to finish their upload.
	a.wg.Wait()
	logger.Info("Agent shut down gracefully.")
	return nil
}

// bootstrapBackgroundTasks fetches engines and notifies Monitool we're
// back online. Errors are non-fatal — they only mean today's failed
// jobs won't be re-armed until next time. The parent context is
// cancelled when the agent is shutting down (e.g. server bind failure),
// which aborts any in-flight HTTP call instead of dragging the
// shutdown out for seconds.
func (a *Agent) bootstrapBackgroundTasks(parent context.Context) {
	ctx, cancel := context.WithTimeout(parent, 30*time.Second)
	defer cancel()

	if a.engineCache.IsEmpty() {
		logger.Info("Engines cache is empty — fetching from Monitool")
		engs, err := a.client.FetchEngines(ctx)
		switch {
		case errors.Is(err, api.ErrEnginesEndpointMissing):
			logger.Info("Engines fetch endpoint not yet implemented on Monitool — " +
				"waiting for POST /api/v1/engines/update push instead")
		case err != nil:
			logger.Warn("Initial engines fetch failed: %v", err)
		default:
			if cacheErr := a.engineCache.Replace(engs); cacheErr != nil {
				logger.Warn("Could not persist engines cache: %v", cacheErr)
			} else {
				logger.Info("Engines cache seeded with %d engines", len(engs))
			}
		}
	} else {
		logger.Info("Engines cache loaded from disk (%d engines, updated %s)",
			len(a.engineCache.Get()), a.engineCache.UpdatedAt().Format(time.RFC3339))
	}

	rec, err := a.client.Reconnect(ctx)
	if err != nil {
		logger.Warn("Reconnect notification failed: %v", err)
		return
	}
	if rec.RearmedJobs > 0 {
		logger.Info("Reconnect ok — Monitool re-armed %d previously failed jobs", rec.RearmedJobs)
	} else {
		logger.Info("Reconnect ok — no failed jobs needed re-arming")
	}

	// Phase E — Monitool always rearms today's local_ready rows back
	// to pending on reconnect (see rearmTodayFailedJobsForAgent), so
	// any zip we left staged in the queue dir before the restart is
	// now orphaned: Monitool will re-trigger a fresh dump and the old
	// zip would never be requested via /api/v1/upload-now. Sweep them
	// up so the queue dir never grows without bound.
	a.discardOrphanedQueueEntries()

	// Phase F — same logic for the durable job log: any record left
	// in `running` / `local_ready` / `uploading` from a previous
	// process is orphaned, since the in-flight goroutine is gone
	// and the staged zip (if any) was just discarded above. Flip
	// them to `error_fatal` so the Phase F reconcile pull returns a
	// definitive answer; otherwise Monitool would keep refreshing
	// `progress_updated_at` for a job that's never coming back.
	if flipped, err := a.jobLog.InvalidateNonTerminal(
		"agent process restarted; in-flight job aborted"); err != nil {
		logger.Warn("Could not invalidate stale job log records: %v", err)
	} else if flipped > 0 {
		logger.Info("Invalidated %d stale non-terminal job log records as error_fatal", flipped)
	}
	// Drop terminal-state records older than 24 h (Phase F retention
	// floor). Skipping this is harmless — Monitool's reconcile cron
	// only polls rows whose `created_at >= NOW() - 24 HOUR` — but
	// keeping old files around forever is untidy.
	if pruned, err := a.jobLog.Prune(); err != nil {
		logger.Warn("Could not prune stale job log records: %v", err)
	} else if pruned > 0 {
		logger.Info("Pruned %d job log records past 24 h retention", pruned)
	}
}

// runJobLogPruneLoop runs Phase F retention pruning on a 1-hour
// cadence until the parent context is cancelled. Errors are logged
// but never fatal — the next tick re-tries.
func (a *Agent) runJobLogPruneLoop(ctx context.Context) {
	const pruneInterval = 1 * time.Hour
	t := time.NewTicker(pruneInterval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			if pruned, err := a.jobLog.Prune(); err != nil {
				logger.Warn("Periodic job log prune failed: %v", err)
			} else if pruned > 0 {
				logger.Info("Periodic prune removed %d old job log records", pruned)
			}
		}
	}
}

// discardOrphanedQueueEntries removes every staged zip in the queue
// dir. Called after a successful reconnect — Monitool's reconnect
// handler rearms our local_ready rows back to pending, so anything
// we held from a previous process instance is no longer wanted.
func (a *Agent) discardOrphanedQueueEntries() {
	entries, err := backup.ListEntries(a.cfg.TempBackupDir)
	if err != nil {
		logger.Warn("Could not enumerate queue dir for orphan cleanup: %v", err)
		return
	}
	if len(entries) == 0 {
		return
	}
	cleared := 0
	for _, e := range entries {
		if err := backup.DeleteEntry(a.cfg.TempBackupDir, e.JobID); err != nil {
			logger.Warn("Failed to delete orphaned queue entry %s: %v", e.JobID, err)
			continue
		}
		cleared++
	}
	if cleared > 0 {
		logger.Info("Discarded %d orphaned queue entries (Monitool will re-trigger today's rearmed jobs)", cleared)
	}
}

// startJob is the callback the HTTPS health handler invokes when it
// accepts a takeBackup=true trigger. The slot has already been claimed
// in jobctl by handleHealth.
//
// zipPassword, when non-empty, asks the executor to emit a
// WinZip-AES-256 encrypted root zip. The value lives only in this
// goroutine's stack frame — it is never persisted in the queue
// sidecar, the agent log, or runtime state. We validate it up-front so
// a bad password fails the job before any DB connections are opened.
//
// Phase E slot ownership:
//
//   - Pre-zip error (no engines, dump-all-failed, zip failure, …)
//     → reportFatal + release slot here. Monitool's retry loop kicks in.
//   - Execute() returned a backup-ready 409 ("job moved past local_ready")
//     → release slot here. The zip is already deleted by Execute.
//   - Execute() succeeded → DO NOT release. The agent is now sitting
//     on a queued zip, waiting for /api/v1/upload-now. The startUpload
//     callback is responsible for releasing the slot when the upload
//     finishes (success or failure).
func (a *Agent) startJob(jobID, scheduledFor, zipPassword string) {
	a.wg.Add(1)
	go func() {
		defer a.wg.Done()

		logger.Info("═══ Running backup job: %s (encrypted=%v) ═══", jobID, zipPassword != "")

		// Phase F — durable record. Persist BEFORE any DB or
		// Monitool work so a process crash mid-dump still leaves a
		// trail the reconcile pull can read. InvalidateNonTerminal
		// at startup will flip this to error_fatal if we never
		// reach a happier state.
		if err := a.jobLog.MarkRunning(jobID); err != nil {
			logger.Warn("Could not persist running state in job log for %s: %v", jobID, err)
		}

		if err := backup.ValidateZipPassword(zipPassword); err != nil {
			msg := fmt.Sprintf("rejected zipPassword from trigger: %v", err)
			logger.Error("Job %s FAILED: %s", jobID, msg)
			ctx, cancel := context.WithCancel(context.Background())
			reporter := &backup.APIReporter{Client: a.client, JobID: jobID, JobLog: a.jobLog}
			reporter.Report(ctx, backup.StateError, "", msg, nil)
			cancel()
			a.markFatalAndReport(jobID, joblog.CodeCompressFailed, msg)
			a.jobCtl.Release()
			return
		}

		engines := a.engineCache.Get()
		if len(engines) == 0 {
			fetchCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			engs, ferr := a.client.FetchEngines(fetchCtx)
			cancel()
			switch {
			case errors.Is(ferr, api.ErrEnginesEndpointMissing):
				logger.Warn("Cache empty and Monitool has no engines endpoint — " +
					"backup will fail until engines are pushed via /api/v1/engines/update")
			case ferr != nil:
				logger.Warn("Engines fetch fallback failed: %v", ferr)
			default:
				_ = a.engineCache.Replace(engs)
				engines = engs
			}
		}

		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()

		reporter := &backup.APIReporter{Client: a.client, JobID: jobID, JobLog: a.jobLog}
		reporter.Report(ctx, backup.StateQueued, "", "job accepted, preparing", nil)

		if len(engines) == 0 {
			msg := "no engines configured for this server (cache empty + fetch failed)"
			logger.Error("Job %s FAILED: %s", jobID, msg)
			reporter.Report(ctx, backup.StateError, "", msg, nil)
			a.markFatalAndReport(jobID, joblog.CodeDumpToolFailed, msg)
			a.jobCtl.Release()
			return
		}

		err := backup.Execute(ctx, a.client, backup.BackupConfig{
			TempDir:     a.cfg.TempBackupDir,
			ChunkSize:   a.cfg.ChunkSizeBytes,
			AgentConfig: a.cfg,
			JobLog:      a.jobLog,
		}, backup.Job{
			JobID:        jobID,
			ScheduledFor: scheduledFor,
			Engines:      engines,
			ZipPassword:  zipPassword,
		}, reporter)

		if err != nil {
			switch {
			case errors.Is(err, api.ErrBackupReadyAlreadyPast):
				// Monitool said this row is no longer in
				// local_ready. Don't send a redundant /fail — the
				// row is past the agent's reporting window. The
				// joblog record was created by Execute with
				// state=local_ready; flip it to done so reconcile
				// gives a clean answer if it ever pulls.
				logger.Warn("Job %s: Monitool no longer expects this backup; releasing slot", jobID)
				if derr := a.jobLog.MarkDone(jobID); derr != nil {
					logger.Warn("Could not mark job %s done after backup-ready-past: %v", jobID, derr)
				}
				a.jobCtl.Release()
				return

			case errors.Is(err, backup.ErrBackupReadyMonitoolTransient):
				// Phase F happy path: zip is staged + manifest
				// persisted in the joblog as local_ready. The
				// transient lastError was already attached by
				// Execute. Release the slot — Monitool's reconcile
				// pull will recover the job.
				logger.Warn("Job %s: zip staged but Monitool unreachable (%v); "+
					"releasing slot, Phase F reconcile will recover", jobID, err)
				a.jobCtl.Release()
				return

			default:
				// Genuine local fatal — DB connection, dump-tool
				// exit, zip failure, hash mismatch, disk full, etc.
				logger.Error("Job %s FAILED: %v", jobID, err)
				reporter.Report(ctx, backup.StateError, "", err.Error(), nil)
				a.markFatalAndReport(jobID, joblog.ClassifyLocalFatal(err), err.Error())
				a.jobCtl.Release()
				return
			}
		}

		// Success path: zip is staged in the queue dir and Monitool
		// has been notified. The slot stays claimed; startUpload
		// will release it when /api/v1/upload-now arrives.
		logger.Info("═══ Job %s staged; waiting for upload-now permit ═══", jobID)
	}()
}

// startUpload is the callback the /api/v1/upload-now handler invokes
// after it has verified the staged zip exists on disk. Runs the
// chunked upload against Monitool and releases the single-flight slot
// when finished.
func (a *Agent) startUpload(jobID string) {
	a.wg.Add(1)
	go func() {
		defer a.wg.Done()
		defer a.jobCtl.Release()

		logger.Info("═══ Uploading backup for job: %s ═══", jobID)

		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()

		reporter := &backup.APIReporter{Client: a.client, JobID: jobID, JobLog: a.jobLog}

		err := backup.RunUpload(ctx, a.client, backup.BackupConfig{
			TempDir:     a.cfg.TempBackupDir,
			ChunkSize:   a.cfg.ChunkSizeBytes,
			AgentConfig: a.cfg,
			JobLog:      a.jobLog,
		}, jobID, reporter)

		if err != nil {
			logger.Error("Upload for job %s FAILED: %v", jobID, err)
			reporter.Report(ctx, backup.StateError, "", err.Error(), nil)
			a.markFatalAndReport(jobID, joblog.ClassifyLocalFatal(err), err.Error())
			return
		}
		logger.Info("═══ Job %s upload completed successfully ═══", jobID)
	}()
}

// markFatalAndReport stamps the durable joblog record as
// `error_fatal` (so a Phase F reconcile pull tells Monitool to fail
// the job) AND posts `/api/backups/fail` for the legacy alert-email
// path. Both are best-effort: a failure of either side just gets
// logged. Used for local fatal errors only — transient Monitool
// failures must NOT route through here, otherwise an alert email
// fires for every dropped TLS handshake.
func (a *Agent) markFatalAndReport(jobID, code, errMsg string) {
	if err := a.jobLog.MarkErrorFatal(jobID, code, errMsg); err != nil {
		logger.Warn("Could not persist error_fatal in job log for %s: %v", jobID, err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	if err := a.client.ReportFailure(ctx, jobID, errMsg); err != nil {
		logger.Error("Failed to report job failure to Monitool: %v", err)
		return
	}
	logger.Info("Reported failure for job %s to Monitool", jobID)
}

func (a *Agent) logBanner() {
	logger.Info("══════════════════════════════════════════════════════════════")
	logger.Info("  ekbak starting (Phase F — durable job log + reconcile)")
	logger.Info("  Agent ID   : %s", a.cfg.AgentID)
	logger.Info("  Hostname   : %s", a.cfg.Hostname)
	logger.Info("  Monitool   : %s", a.cfg.MonitoolURL)
	logger.Info("  Listen     : %s:%d (HTTPS, self-signed)", a.cfg.ListenAddr, a.cfg.ListenPort)
	logger.Info("  Chunk Size : %d bytes", a.cfg.ChunkSizeBytes)
	logger.Info("  Job Log    : %s", a.jobLog.Dir())
	logger.Info("  PID        : %d", os.Getpid())
	logger.Info("══════════════════════════════════════════════════════════════")
}
