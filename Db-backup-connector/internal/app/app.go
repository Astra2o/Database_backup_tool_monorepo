// Package app is the application coordinator. It wires every other
// package together (config + secrets + storage + api + services) and
// exposes a single Bindings struct that the Wails frontend talks to.
//
// Lifecycle:
//   New              — construct everything but don't start network/IO.
//   Startup(ctx)     — called once by Wails when the window opens.
//   StartServices()  — kicks the SSE + poller + downloader + retention loops.
//                       called automatically if creds exist.
//   StopServices()   — graceful shutdown of all background loops.
//   Shutdown(ctx)    — called by Wails on window close: flush logs, close DB.
package app

import (
	"context"
	"fmt"
	"sync"
	"time"

	"go.uber.org/zap"

	"github.com/dbbackuptool/collector/internal/api"
	"github.com/dbbackuptool/collector/internal/autostart"
	"github.com/dbbackuptool/collector/internal/config"
	"github.com/dbbackuptool/collector/internal/events"
	"github.com/dbbackuptool/collector/internal/lockout"
	"github.com/dbbackuptool/collector/internal/logger"
	"github.com/dbbackuptool/collector/internal/platform"
	"github.com/dbbackuptool/collector/internal/secrets"
	"github.com/dbbackuptool/collector/internal/services/discovery"
	"github.com/dbbackuptool/collector/internal/services/downloader"
	"github.com/dbbackuptool/collector/internal/services/inventorysync"
	"github.com/dbbackuptool/collector/internal/services/reconcile"
	"github.com/dbbackuptool/collector/internal/services/registration"
	"github.com/dbbackuptool/collector/internal/services/retention"
	"github.com/dbbackuptool/collector/internal/services/serversync"
	"github.com/dbbackuptool/collector/internal/shortcut"
	"github.com/dbbackuptool/collector/internal/storage"
)

// autostartHeadlessArgs are the CLI arguments we register with the
// Windows Run key so the auto-launched process starts in headless mode
// (window hidden, services still running). Keep in sync with the
// flag definition in main.go.
var autostartHeadlessArgs = []string{"--headless"}

// App owns every long-lived dependency. There's exactly one per process.
type App struct {
	ctx     context.Context
	paths   *platform.Paths
	log     logger.Logger
	cfg     *config.Store
	secrets secrets.Store
	db      *storage.DB
	bus     *events.Bus
	lockout *lockout.Store

	apic *api.Client

	registration *registration.Service
	discovery    *discovery.Service
	downloader   *downloader.Manager
	retention    *retention.Service
	inventory    *inventorysync.Service
	reconcile    *reconcile.Service
	servers      *serversync.Service

	bindings *Bindings

	mu              sync.Mutex
	servicesRunning bool
	svcCancel       context.CancelFunc

	// lockMu guards re-entrancy of triggerLockout — many goroutines
	// (poller, downloader, sse) can race to report the same 401 and
	// we only want to react to the first one.
	lockMu sync.Mutex
}

// New constructs the App without starting any background work. Wails
// calls this from main.main before runtime.Run.
func New() (*App, error) {
	paths, err := platform.Resolve()
	if err != nil {
		return nil, fmt.Errorf("paths: %w", err)
	}

	log, err := logger.New(paths.LogsDir, false)
	if err != nil {
		return nil, fmt.Errorf("logger: %w", err)
	}
	log.Info("collector booting", zap.String("appDir", paths.Root))

	cfgStore, err := config.Open(paths.ConfigFile, config.Defaults(paths.DownloadDir))
	if err != nil {
		return nil, fmt.Errorf("config: %w", err)
	}

	secStore, err := secrets.NewStore(paths.SecretsFile)
	if err != nil {
		return nil, fmt.Errorf("secrets: %w", err)
	}

	db, err := storage.Open(paths.DBFile)
	if err != nil {
		return nil, fmt.Errorf("storage: %w", err)
	}

	bus := events.NewBus()

	lockStore, err := lockout.New(paths.LockoutFile)
	if err != nil {
		// A corrupted lockout file should not block boot; log and
		// proceed treating the connector as un-locked. The 401 hook
		// will simply re-create the file on next /poll.
		log.Warn("lockout: load failed; treating as cleared", zap.Error(err))
		lockStore, _ = lockout.New(paths.LockoutFile + ".invalid")
	}

	apic, err := api.New(api.Config{
		BaseURL:       cfgStore.Get().MonitoolURL,
		CertPinSHA256: cfgStore.Get().CertPinSHA256,
	})
	if err != nil {
		return nil, fmt.Errorf("api: %w", err)
	}

	// Load existing credentials (if any) into the API client.
	if creds, ok, err := secStore.Load(); err != nil {
		log.Warn("secrets load failed", zap.Error(err))
	} else if ok {
		_ = apic.Update(func(cfg *api.Config) {
			if creds.MonitoolURL != "" {
				cfg.BaseURL = creds.MonitoolURL
			}
			cfg.Token = creds.Token
			cfg.CollectorID = creds.CollectorID
		})
	}

	a := &App{
		paths:   paths,
		log:     log,
		cfg:     cfgStore,
		secrets: secStore,
		db:      db,
		bus:     bus,
		lockout: lockStore,
		apic:    apic,
	}

	// Install the 401-with-reason hook so any background loop that
	// hits the new lockout envelope routes through one place.
	apic.SetUnauthorizedHook(func(reason, message, serverTime string) {
		a.triggerLockout(reason, message, serverTime)
	})

	a.registration = registration.New(apic, secStore, db.Settings, log)
	a.discovery = discovery.New(discovery.Deps{
		API: apic, Queue: db.Queue, PollSt: db.Poll, Log: log, Bus: bus,
		Settings: a.discoverySettings,
		// `a.runCatchUp` reads a.discovery and a.servers, both of which
		// are nil at the moment this closure is captured but are set
		// before the SSE adapter ever invokes the hook (services start
		// strictly after `a` is fully constructed in `New`).
		CatchUp: a.runCatchUp,
	})
	a.downloader = downloader.New(downloader.Deps{
		API: apic, Queue: db.Queue, History: db.History, Overrides: db.Overrides,
		Log: log, Bus: bus, Settings: a.downloaderSettings,
	})
	a.inventory = inventorysync.New(inventorysync.Deps{
		API: apic, History: db.History, Overrides: db.Overrides,
		Log: log, Settings: a.inventorySettings,
	})
	a.retention = retention.New(retention.Deps{
		History: db.History, Overrides: db.Overrides,
		State: db.Settings, Vacuum: db.Vacuum,
		Log: log, Bus: bus,
		Settings:      a.retentionSettings,
		SyncInventory: a.inventory.Sync,
	})
	a.reconcile = reconcile.New(reconcile.Deps{
		Queue: db.Queue, History: db.History, Log: log,
		Settings: a.reconcileSettings,
	})
	a.servers = serversync.New(serversync.Deps{
		API: apic, Cache: db.Servers, PollSt: db.Poll, Log: log, Bus: bus,
	})

	a.bindings = newBindings(a)
	return a, nil
}

// Bindings is exposed to Wails (main.go uses app.Bindings()).
func (a *App) Bindings() *Bindings { return a.bindings }

// Ctx returns the Wails startup context, or nil before Startup has
// fired. The SingleInstanceLock callback in main.go needs this to
// call runtime.WindowShow when a second collector.exe launches; nil
// during the few hundred ms between process start and OnStartup is
// expected and the caller must handle it.
func (a *App) Ctx() context.Context { return a.ctx }

// Startup is called by Wails once the window is ready. We subscribe
// the runtime emitter to our bus and, if credentials exist, fire up
// services.
//
// A persisted lockout takes precedence over everything: the file at
// `<root>/lockout.json` is the source of truth for "admin stopped us".
// While it exists we never start services — not on this boot, not on
// any subsequent PC startup. The window still opens so the operator
// can see the explanation and click Register / Uninstall / Check
// Status, but no /poll, /pending-backups or SSE call is ever made.
func (a *App) Startup(ctx context.Context) {
	a.ctx = ctx
	a.bus.Subscribe(newRuntimeEmitter(ctx))

	// Drop a Start-menu shortcut so the user can find the connector
	// by typing its name in Windows search. This is independent of
	// autostart (the user may not want auto-launch but always wants
	// to be able to find the app). We do it every boot so a moved /
	// upgraded exe heals itself, and we run it on a goroutine because
	// shelling out to PowerShell takes ~300ms — long enough to be
	// worth keeping off the startup critical path. Errors are logged
	// and swallowed; a missing Start menu entry should never stop
	// the connector from doing its actual job.
	go a.applyShortcut()

	if state, locked := a.lockout.Get(); locked {
		a.log.Warn("startup: lockout active — services will not start",
			zap.String("reason", string(state.Reason)),
			zap.Time("lockedAt", state.LockedAt))
		// Emit on a goroutine so the runtime emitter has time to
		// receive the wails ctx before we fire (the bus does not
		// queue past subscribers).
		go func() {
			a.bus.Emit(events.TopicLockout, state)
		}()
		return
	}

	// Auto-start services if we have credentials.
	if creds, ok, _ := a.secrets.Load(); ok && creds.Token != "" {
		if err := a.StartServices(); err != nil {
			a.log.Error("auto-start services failed", zap.Error(err))
		}
		// Reconcile Windows Run-key with the current config + exe path.
		// Self-healing: if the binary was moved or upgraded the
		// registry value gets rewritten with the new path. We only
		// touch the OS once the connector is actually registered so
		// a half-onboarded install never leaves a dead Run entry.
		a.applyAutoStart()
	} else {
		a.log.Info("no credentials yet — onboarding required")
	}
}

// applyAutoStart pushes the current config.AutoStartOnLogin choice to
// the OS-level Run-key registration. Safe to call on any goroutine —
// the autostart package guards its own state. Errors are logged and
// swallowed: a failed registry write should never stop the connector
// from doing its actual job.
func (a *App) applyAutoStart() {
	cfg := a.cfg.Get()
	if err := autostart.Apply(autostart.Desired{
		Enabled: cfg.AutoStartOnLogin,
		Args:    autostartHeadlessArgs,
	}); err != nil {
		a.log.Warn("autostart apply failed", zap.Bool("enabled", cfg.AutoStartOnLogin), zap.Error(err))
		return
	}
	if cfg.AutoStartOnLogin {
		a.log.Info("autostart registered")
	} else {
		a.log.Info("autostart deregistered")
	}
}

// applyShortcut ensures the per-user Start-menu shortcut for the
// connector exists and points at the currently-running exe. Safe to
// call on any goroutine; the shortcut package guards its own state.
// Always enabled — we want the app to be findable in Windows search
// regardless of the autostart toggle. If we ever expose a "Show in
// Start menu" toggle in Settings, wire it through here.
func (a *App) applyShortcut() {
	if err := shortcut.Apply(shortcut.Desired{Enabled: true}); err != nil {
		a.log.Warn("shortcut apply failed", zap.Error(err))
		return
	}
	a.log.Info("start-menu shortcut ensured")
}

// disableAutoStart is the explicit "stop launching us at login" path,
// used by ResetRegistration and UninstallSelf so a stale Run entry
// doesn't keep launching a credential-less connector after the user
// has unregistered. We do NOT consult cfg here — the caller has
// already decided the connector should stop.
func (a *App) disableAutoStart() {
	if err := autostart.Apply(autostart.Desired{Enabled: false}); err != nil {
		a.log.Warn("autostart disable failed", zap.Error(err))
		return
	}
	a.log.Info("autostart deregistered")
}

// Shutdown is called by Wails when the process is exiting (Quit), not
// when the operator closes the window — HideWindowOnClose keeps us alive.
func (a *App) Shutdown(_ context.Context) {
	a.StopServices()
	_ = a.db.Close()
	_ = a.log.Sync()
}

// StartServices starts every background loop. Called automatically on
// boot if creds exist; also called by Bindings.Register after a
// successful registration.
func (a *App) StartServices() error {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.servicesRunning {
		return nil
	}
	if a.ctx == nil {
		return fmt.Errorf("services: context not yet set")
	}
	cctx, cancel := context.WithCancel(a.ctx)
	a.svcCancel = cancel

	// Adopt any rows the previous process left mid-flight. We are a
	// fresh process — no goroutines can actually be holding those
	// rows — so they're orphans by definition. Doing this BEFORE
	// downloader.Start() ensures the workers see them as `queued`
	// from the very first tick instead of waiting for the 5-minute
	// reconcile sweep.
	if ids, err := a.db.Queue.ResetAllInFlight(); err != nil {
		a.log.Warn("startup: reset orphaned in-flight rows failed", zap.Error(err))
	} else if len(ids) > 0 {
		a.log.Info("startup: re-queued orphaned in-flight rows",
			zap.Int("count", len(ids)),
			zap.Strings("backupIds", ids))
	}

	a.discovery.Start(cctx)
	a.downloader.Start(cctx)
	a.retention.Start(cctx)
	a.reconcile.Start(cctx)
	a.servers.Start(cctx)
	go a.runDailyHousekeeping(cctx)
	a.servicesRunning = true
	a.log.Info("services started")

	// Boot-time force-api: when background polling is OFF, runPoller's
	// gate skips the immediate first-tick and serversync only refreshes
	// if its 24h cache window has expired. That would leave a freshly
	// booted SSE-only collector with stale local state until the user
	// hits "Sync now". Fire a one-shot catch-up to seed /poll +
	// /pending-backups + /servers so SSE has accurate baseline state
	// to layer events on top of.
	//
	// When polling is ON we skip this — runPoller's first-tick handles
	// the poll and serversync handles the server list on its own
	// schedule, so an extra fire here would just duplicate the calls.
	if !a.cfg.Get().PollingEnabled {
		go func() {
			a.log.Info("boot: polling is disabled, running force-api catch-up")
			a.runCatchUp(cctx)
		}()
	}
	return nil
}

// StopServices stops all background loops in reverse order.
func (a *App) StopServices() {
	a.mu.Lock()
	defer a.mu.Unlock()
	if !a.servicesRunning {
		return
	}
	a.servers.Stop()
	a.reconcile.Stop()
	a.retention.Stop()
	a.downloader.Stop()
	a.discovery.Stop()
	if a.svcCancel != nil {
		a.svcCancel()
	}
	a.servicesRunning = false
	a.log.Info("services stopped")
}

// --- Settings projection helpers --------------------------------------------
//
// Each background service consumes only the bits of config it cares
// about. These thin projection functions are passed to the services so
// they always see the latest values (settings live-update without
// restart for everything except parallelism).

func (a *App) discoverySettings() discovery.Settings {
	c := a.cfg.Get()
	return discovery.Settings{
		PollIntervalSeconds: c.PollIntervalSeconds,
		SSEEnabled:          c.SSEEnabled,
		PollingEnabled:      c.PollingEnabled,
	}
}

func (a *App) downloaderSettings() downloader.Settings {
	c := a.cfg.Get()
	return downloader.Settings{
		ParallelDownloads:      c.ParallelDownloads,
		MaxAttempts:            c.MaxAttempts,
		DefaultRetentionDays:   c.DefaultRetentionDays,
		DownloadPath:           c.DownloadPath,
		OrganiseByServer:       c.OrganiseByServer,
		MinFreeDiskGB:          c.MinFreeDiskGB,
		VerifyChecksumOnReplay: c.VerifyChecksumOnReplay,
	}
}

func (a *App) retentionSettings() retention.Settings {
	c := a.cfg.Get()
	return retention.Settings{
		DailyRetentionDays:   c.DefaultRetentionDays,
		WeeklyRetentionCount: c.WeeklyRetentionCount,
		YearlyRetentionSlots: c.YearlyRetentionSlots,
		HistoryRetentionDays: c.HistoryRetentionDays,
	}
}

func (a *App) inventorySettings() inventorysync.Settings {
	c := a.cfg.Get()
	return inventorysync.Settings{
		DailyRetentionDays:   c.DefaultRetentionDays,
		WeeklyRetentionCount: c.WeeklyRetentionCount,
		YearlyRetentionSlots: c.YearlyRetentionSlots,
	}
}

func (a *App) reconcileSettings() reconcile.Settings {
	return reconcile.Settings{DownloadPath: a.cfg.Get().DownloadPath}
}

// runDailyHousekeeping re-syncs pending backups and the server list
// every 24 hours. Office PCs reboot daily so boot-time catch-up covers
// them; always-on (24x7) connectors need this calendar tick to stay in
// sync with Monitool without a reboot.
func (a *App) runDailyHousekeeping(ctx context.Context) {
	t := time.NewTicker(24 * time.Hour)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			a.log.Info("daily: running pending-backup and server-list sync")
			a.runCatchUp(ctx)
		}
	}
}

// runCatchUp is the "force-api" resync used in two places:
//
//  1. At boot when PollingEnabled is false — runPoller will not kick
//     a first /poll, so we need to seed local state explicitly.
//  2. On SSE re-connect after a network outage (wired via
//     discovery.Deps.CatchUp) — recovers events the server may have
//     dispatched while the stream was down.
//
// It always fires both the discovery ForcePoll (/poll + /pending-
// backups) and serversync.Refresh (/servers), regardless of the
// PollingEnabled toggle: this is a recovery action, not periodic
// background polling. Errors are logged and swallowed — the caller
// runs us in a goroutine and we should never tear down the service
// for a single failed catch-up.
func (a *App) runCatchUp(ctx context.Context) {
	if a.discovery != nil {
		if err := a.discovery.ForcePoll(ctx); err != nil {
			a.log.Warn("catchup: force poll failed", zap.Error(err))
		}
	}
	if a.servers != nil {
		if err := a.servers.Refresh(ctx); err != nil {
			a.log.Warn("catchup: server refresh failed", zap.Error(err))
		}
	}
}

// runOnce blocks for the given duration to give context-aware methods
// a way to nap without bringing in a third dependency.
func sleep(ctx context.Context, d time.Duration) {
	select {
	case <-ctx.Done():
	case <-time.After(d):
	}
}

// --- Lockout ------------------------------------------------------------------

// triggerLockout is invoked from the api.Client hook whenever the
// server returns 401 with one of the structured reasons. It is safe
// against the storm of 401s that arrive when many goroutines (poll,
// SSE, downloader) discover the deactivation simultaneously — we only
// act on the first one within the configured set of reasons.
//
// Behaviour per reason:
//
//	DEACTIVATED    — keep the token and credentials so "Check status"
//	                 can call /poll again; just stop services.
//	INVALID_TOKEN  — token is unusable; wipe credentials so the UI
//	                 routes to "Register again".
//	REVOKED        — the row is gone server-side; wipe credentials.
//
// In all three cases the lockout state is persisted to disk and an
// event fires so the UI can swap to the lockout page immediately.
func (a *App) triggerLockout(reason, message, serverTime string) {
	r := lockout.Reason(reason)
	if !r.IsKnown() {
		return
	}

	a.lockMu.Lock()
	defer a.lockMu.Unlock()

	// Idempotent: if we already locked with the same reason, just
	// refresh ServerTime and move on. A new reason replaces the old.
	if prev, ok := a.lockout.Get(); ok && prev.Reason == r {
		prev.ServerTime = serverTime
		if message != "" {
			prev.Message = message
		}
		_ = a.lockout.Set(prev)
		a.bus.Emit(events.TopicLockout, prev)
		return
	}

	a.log.Warn("lockout triggered by server",
		zap.String("reason", string(r)),
		zap.String("serverTime", serverTime))

	// Stop every background loop and cancel in-flight downloads.
	// This is what fulfils "polling rok do, backend service bhi rok
	// do" — no more network IO after this returns.
	a.StopServices()

	// Remember who locked us so the UI can show it.
	creds, hasCreds, _ := a.secrets.Load()
	st := lockout.State{
		Reason:      r,
		Message:     message,
		ServerTime:  serverTime,
		LockedAt:    time.Now().UTC(),
		MonitoolURL: a.cfg.Get().MonitoolURL,
	}
	if hasCreds {
		st.CollectorID = creds.CollectorID
		if st.MonitoolURL == "" {
			st.MonitoolURL = creds.MonitoolURL
		}
	}

	// INVALID_TOKEN and REVOKED ⇒ token unusable / row gone. Drop
	// the credentials so a stale JWT cannot be replayed by a future
	// boot and so the UI routes to a full Register-again form.
	switch r {
	case lockout.ReasonInvalidToken, lockout.ReasonRevoked:
		if err := a.secrets.Clear(); err != nil {
			a.log.Warn("lockout: clear secrets failed", zap.Error(err))
		} else {
			st.TokenWiped = true
		}
		_ = a.apic.Update(func(cfg *api.Config) {
			cfg.Token = ""
			cfg.CollectorID = ""
		})
	}

	if err := a.lockout.Set(st); err != nil {
		a.log.Error("lockout: persist failed", zap.Error(err))
	}
	a.bus.Emit(events.TopicLockout, st)
}

// ClearLockout removes the on-disk lockout flag and, if credentials
// still exist, restarts services. Used by the "Check status" button
// after a successful /poll proves the connector is reactivated.
//
// The caller is responsible for confirming the server now accepts the
// token before invoking this. We do not re-call /poll here — the
// caller does that and decides based on the outcome.
func (a *App) ClearLockout() error {
	if err := a.lockout.Clear(); err != nil {
		return err
	}
	a.log.Info("lockout cleared")
	a.bus.Emit(events.TopicLockout, nil)

	if creds, ok, _ := a.secrets.Load(); ok && creds.Token != "" {
		if err := a.StartServices(); err != nil {
			return fmt.Errorf("start services after clear: %w", err)
		}
	}
	return nil
}

// LockoutState returns the current lockout snapshot for the UI. nil
// means "not locked, normal operation".
func (a *App) LockoutState() *lockout.State {
	if st, ok := a.lockout.Get(); ok {
		return &st
	}
	return nil
}
