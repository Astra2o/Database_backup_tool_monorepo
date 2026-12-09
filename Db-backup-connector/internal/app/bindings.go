package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"strings"
	"time"

	wruntime "github.com/wailsapp/wails/v2/pkg/runtime"

	"github.com/dbbackuptool/collector/internal/api"
	"github.com/dbbackuptool/collector/internal/autostart"
	"github.com/dbbackuptool/collector/internal/config"
	"github.com/dbbackuptool/collector/internal/lockout"
	"github.com/dbbackuptool/collector/internal/platform"
	"github.com/dbbackuptool/collector/internal/services/discovery"
	"github.com/dbbackuptool/collector/internal/services/registration"
	"github.com/dbbackuptool/collector/internal/services/retention"
	"github.com/dbbackuptool/collector/internal/shortcut"
	"github.com/dbbackuptool/collector/internal/storage"
)

// Bindings is the methods Wails generates JS shims for. Every method
// is small and delegates to internal services — this file is the
// "controller" layer.
type Bindings struct {
	app *App
}

func newBindings(a *App) *Bindings { return &Bindings{app: a} }

// --- Onboarding -------------------------------------------------------------

// SetupStatus is the response from GetSetupStatus.
type SetupStatus struct {
	Registered      bool      `json:"registered"`
	MonitoolURL     string    `json:"monitoolUrl"`
	MachineName     string    `json:"machineName"`
	CollectorID     string    `json:"collectorId"`
	TokenExpiresAt  string    `json:"tokenExpiresAt"`
	AppDirectory    string    `json:"appDirectory"`
	BootedAt        time.Time `json:"bootedAt"`
}

// GetSetupStatus returns the current registration state to the UI.
func (b *Bindings) GetSetupStatus() SetupStatus {
	cfg := b.app.cfg.Get()
	creds, ok, _ := b.app.secrets.Load()
	if !ok {
		return SetupStatus{
			Registered:   false,
			MonitoolURL:  cfg.MonitoolURL,
			MachineName:  cfg.MachineName,
			AppDirectory: b.app.paths.Root,
			BootedAt:     time.Now(),
		}
	}
	return SetupStatus{
		Registered:     true,
		MonitoolURL:    creds.MonitoolURL,
		MachineName:    cfg.MachineName,
		CollectorID:    creds.CollectorID,
		TokenExpiresAt: creds.TokenExpiresAt,
		AppDirectory:   b.app.paths.Root,
		BootedAt:       time.Now(),
	}
}

// Register runs the onboarding flow: register with monitool, store
// credentials, persist machine name + url to config, then start
// services if they aren't already running.
func (b *Bindings) Register(req registration.Request) (registration.Result, error) {
	res, err := b.app.registration.Register(b.bgCtx(), req)
	if err != nil {
		return registration.Result{}, err
	}
	if err := b.app.cfg.Patch(func(c *config.Config) {
		c.MonitoolURL = req.MonitoolURL
		c.MachineName = req.MachineName
	}); err != nil {
		return res, fmt.Errorf("persist config: %w", err)
	}
	if err := b.app.StartServices(); err != nil {
		return res, fmt.Errorf("start services: %w", err)
	}
	// Onboarding succeeded — honour the AutoStartOnLogin default
	// (true by config.Defaults) by registering with the Windows Run
	// key now. The user can flip it off in Settings.
	b.app.applyAutoStart()
	return res, nil
}

// ResetRegistration stops services, wipes credentials, returns the UI
// to onboarding state. Also clears any lockout flag so the next
// Register call is not blocked.
func (b *Bindings) ResetRegistration() error {
	b.app.StopServices()
	// Stop launching ourselves at login too — a reset means the
	// operator is unregistering the connector, not just signing
	// out, so the Run entry should go with the credentials.
	b.app.disableAutoStart()
	if err := b.app.lockout.Clear(); err != nil {
		b.app.log.Warn("resetRegistration: clear lockout failed")
	}
	return b.app.registration.Reset()
}

// --- Lockout ----------------------------------------------------------------

// LockoutState is the JSON shape the frontend uses. Mirrors
// lockout.State but with explicit json tags / type aliases so the
// generated wails shim stays stable even if internal/lockout changes.
type LockoutState struct {
	Reason      string `json:"reason"`
	Message     string `json:"message"`
	ServerTime  string `json:"serverTime"`
	LockedAt    string `json:"lockedAt"`
	MonitoolURL string `json:"monitoolUrl"`
	CollectorID string `json:"collectorId"`
	TokenWiped  bool   `json:"tokenWiped"`
}

// GetLockoutState returns the active lockout, or nil when the
// connector is operating normally. The UI calls this on every boot and
// listens on the `lockout:state` event for live changes.
func (b *Bindings) GetLockoutState() *LockoutState {
	st := b.app.LockoutState()
	if st == nil {
		return nil
	}
	return &LockoutState{
		Reason:      string(st.Reason),
		Message:     st.Message,
		ServerTime:  st.ServerTime,
		LockedAt:    st.LockedAt.Format(time.RFC3339),
		MonitoolURL: st.MonitoolURL,
		CollectorID: st.CollectorID,
		TokenWiped:  st.TokenWiped,
	}
}

// LockoutCheckResult is what the "Check status" button receives. When
// `cleared` is true the UI navigates back to the dashboard; otherwise
// it stays on the lockout page and renders the (possibly refreshed)
// state.
type LockoutCheckResult struct {
	Cleared bool          `json:"cleared"`
	State   *LockoutState `json:"state,omitempty"`
}

// RetryAfterDeactivation makes one manual /poll call and reacts to the
// outcome. This is wired to the "Check status" button on the lockout
// page for the DEACTIVATED reason — the only one where the operator is
// supposed to wait it out.
//
//   - 2xx              ⇒ admin re-activated us. ClearLockout, restart
//                        services, return cleared=true.
//   - 401 w/ reason    ⇒ the api hook re-trips lockout (possibly with a
//                        new reason); we surface the latest state to UI.
//   - any other error  ⇒ leave lockout as-is, surface to UI.
//
// We do not loop here — the UI invokes this on demand. There is no
// automatic background retry: that's the whole point of the lockout
// (no polling till an operator action).
func (b *Bindings) RetryAfterDeactivation() (LockoutCheckResult, error) {
	st := b.app.LockoutState()
	if st == nil {
		// Already cleared — race between UI and a previous check.
		return LockoutCheckResult{Cleared: true}, nil
	}

	// Without a token there's no point trying. This shouldn't happen
	// for DEACTIVATED (we keep the token) but we guard anyway.
	creds, ok, _ := b.app.secrets.Load()
	if !ok || creds.Token == "" {
		current := b.GetLockoutState()
		return LockoutCheckResult{Cleared: false, State: current}, nil
	}

	ctx, cancel := context.WithTimeout(b.bgCtx(), 30*time.Second)
	defer cancel()

	_, err := b.app.apic.Poll(ctx, "")
	if err == nil {
		if cerr := b.app.ClearLockout(); cerr != nil {
			return LockoutCheckResult{}, cerr
		}
		return LockoutCheckResult{Cleared: true}, nil
	}

	// If the error is a 401-with-reason the hook has already refreshed
	// the on-disk state — read it back and hand it to the UI.
	if api.IsUnauthorized(err) {
		return LockoutCheckResult{Cleared: false, State: b.GetLockoutState()}, nil
	}
	// Network / 5xx — keep the existing lockout and tell the UI to
	// surface the transport error so the operator can fix the link
	// before retrying.
	return LockoutCheckResult{Cleared: false, State: b.GetLockoutState()}, err
}

// UninstallSelf is the nuclear button: wipe credentials, lockout state,
// downloaded files index, then exit. The actual binary uninstall (the
// MSI / Inno setup running) is the OS's job — what we do here is
// guarantee no usable state is left behind so the next install is a
// clean slate.
//
// The Wails window closes on exit; Windows users can then uninstall
// from "Apps & features" without the connector trying to phone home.
func (b *Bindings) UninstallSelf() error {
	b.app.StopServices()

	// Drop the Windows Run-key entry first so the user's next login
	// does not relaunch the (about-to-be-deleted) binary.
	b.app.disableAutoStart()

	// Remove the Start-menu shortcut too — leaving a dead .lnk
	// pointing at a deleted exe is the canonical "broken app"
	// experience in Windows search. We swallow the error: a missing
	// shortcut on an already-clean machine should not block the
	// rest of uninstall.
	if err := shortcut.Apply(shortcut.Desired{Enabled: false}); err != nil {
		b.app.log.Warn("uninstall: remove shortcut failed")
	}

	// 1) Drop credentials (DPAPI blob on Windows, AES file elsewhere).
	if err := b.app.secrets.Clear(); err != nil {
		b.app.log.Warn("uninstall: clear secrets failed")
	}

	// 2) Drop the lockout marker so a future install on the same
	//    machine does not inherit our locked-out state.
	if err := b.app.lockout.Clear(); err != nil {
		b.app.log.Warn("uninstall: clear lockout failed")
	}

	// 3) Drop the SQLite queue/history DB so a reinstall starts fresh.
	//    Best-effort — the file might be held by sqlite on Windows;
	//    Close() above releases the handle but if it lingers we just
	//    log and continue.
	_ = b.app.db.Close()
	if b.app.paths.DBFile != "" {
		if err := os.Remove(b.app.paths.DBFile); err != nil && !os.IsNotExist(err) {
			b.app.log.Warn("uninstall: remove db failed")
		}
	}

	// 4) Trigger Wails' graceful shutdown. On the main thread this
	//    closes the window and returns from wails.Run; from a binding
	//    we schedule it so the JSON response is delivered first.
	if b.app.ctx != nil {
		go func(ctx context.Context) {
			time.Sleep(200 * time.Millisecond)
			wruntime.Quit(ctx)
		}(b.app.ctx)
	}
	return nil
}

// reasonsForUI is a tiny readme so the frontend can mirror the strings
// without copy-pasting magic constants. Not currently a Wails binding —
// exposed via type-check on the const so it's still discoverable.
var _ = []string{
	string(lockout.ReasonInvalidToken),
	string(lockout.ReasonDeactivated),
	string(lockout.ReasonRevoked),
}

// --- Settings ---------------------------------------------------------------

// GetSettings returns the live config.
func (b *Bindings) GetSettings() config.Config { return b.app.cfg.Get() }

// UpdateSettings persists a new config and reacts to changes:
// parallelism restart, retention recompute, SSE toggle.
//
// Special handling for MonitoolURL: when the URL changes while the
// connector is registered, we first probe the new URL with the current
// token. If that probe fails (network down, 4xx/5xx, etc.) the entire
// save is aborted — nothing on disk or in the API client moves. This
// is what prevents an operator from accidentally pointing the
// connector at an unreachable host and breaking every background loop.
func (b *Bindings) UpdateSettings(next config.Config) error {
	prev := b.app.cfg.Get()

	urlChanged := strings.TrimSpace(next.MonitoolURL) != strings.TrimSpace(prev.MonitoolURL)
	if urlChanged {
		if err := validateMonitoolURL(next.MonitoolURL); err != nil {
			return err
		}
		// Only probe when we have a token to use — pre-registration
		// the field is just informational on the onboarding form.
		creds, ok, _ := b.app.secrets.Load()
		if ok && creds.Token != "" {
			if err := b.probeMonitool(next.MonitoolURL, next.CertPinSHA256, creds.Token); err != nil {
				return fmt.Errorf("could not reach Monitool at %s: %w", next.MonitoolURL, err)
			}
			// Mirror the new URL into the credential blob so the next
			// boot uses it (boot prefers secrets.MonitoolURL over the
			// config file — see app.New).
			creds.MonitoolURL = strings.TrimSpace(next.MonitoolURL)
			if err := b.app.secrets.Save(creds); err != nil {
				return fmt.Errorf("persist credentials: %w", err)
			}
		}
	}

	if err := b.app.cfg.Update(next); err != nil {
		return err
	}
	// Cert pin / URL → push into API client.
	if next.CertPinSHA256 != prev.CertPinSHA256 || urlChanged {
		if err := b.app.apic.Update(func(cfg *api.Config) {
			cfg.CertPinSHA256 = next.CertPinSHA256
			if next.MonitoolURL != "" {
				cfg.BaseURL = strings.TrimSpace(next.MonitoolURL)
			}
		}); err != nil {
			return err
		}
	}
	// Parallelism → restart pool with new size.
	if next.ParallelDownloads != prev.ParallelDownloads && b.app.ctx != nil {
		b.app.downloader.SetConcurrency(b.app.ctx, next.ParallelDownloads)
	}
	// SSE toggle → bounce discovery so it picks up the new flag.
	if next.SSEEnabled != prev.SSEEnabled && b.app.ctx != nil {
		b.app.discovery.Stop()
		b.app.discovery.Start(b.app.ctx)
	}
	// Polling toggle → recompute the Mode badge now (SSE-only vs dual
	// vs offline) instead of waiting for the next poller tick to flip
	// the label. The poller loop itself already re-reads PollingEnabled
	// on every tick, so no restart is needed.
	if next.PollingEnabled != prev.PollingEnabled && b.app.ctx != nil {
		b.app.discovery.RefreshStatus()
	}
	// URL change → also bounce discovery so a fresh /poll fires now
	// (and SSE reconnects to the new host) rather than waiting for
	// the next tick. Skip when there's no token yet so we don't
	// spin up loops that will only error out.
	if urlChanged && b.app.ctx != nil {
		if creds, ok, _ := b.app.secrets.Load(); ok && creds.Token != "" {
			b.app.discovery.Stop()
			b.app.discovery.Start(b.app.ctx)
		}
	}
	// Retention policy → kick a sweep so the new daily window /
	// weekly count / yearly slot count take effect immediately. The
	// service reads the config via its Settings closure on every
	// sweep, so we just need to trigger one — no value to push in.
	if next.DefaultRetentionDays != prev.DefaultRetentionDays ||
		next.WeeklyRetentionCount != prev.WeeklyRetentionCount ||
		next.YearlyRetentionSlots != prev.YearlyRetentionSlots {
		_ = b.app.retention.ApplyPolicyChange(b.bgCtx())
	}
	// AutoStartOnLogin toggle → write/delete the Windows Run-key
	// entry to match. We also re-apply on every save (not just on
	// change) when enabled, so a settings save acts as a "re-link"
	// after an in-place upgrade has moved the exe path.
	if next.AutoStartOnLogin != prev.AutoStartOnLogin || next.AutoStartOnLogin {
		b.app.applyAutoStart()
	}
	return nil
}

// --- App lifecycle ----------------------------------------------------------

// GetAutoStartState exposes the OS-recorded autostart status so the
// Settings page can show the registered exe path and surface drift
// after an in-place upgrade.
func (b *Bindings) GetAutoStartState() autostart.State {
	st, err := autostart.Status()
	if err != nil {
		b.app.log.Warn("autostart status read failed")
	}
	return st
}

// QuitApp is the explicit "shut everything down" action from the
// Settings page or the tray menu. Closing the window sends the app to
// the notification-area tray; background services keep running until
// Quit is used.
//
// We schedule the actual Quit on a goroutine so the JSON response is
// delivered to the React side before the runtime tears down.
func (b *Bindings) QuitApp() error {
	if b.app.ctx == nil {
		return errors.New("ui not ready")
	}
	go func(ctx context.Context) {
		time.Sleep(200 * time.Millisecond)
		wruntime.Quit(ctx)
	}(b.app.ctx)
	return nil
}

// TestMonitoolURL probes a candidate Monitool URL with the current
// connector token. Used by the Settings UI before the operator hits
// Save so they can verify a new URL (e.g. a freshly rotated ngrok
// tunnel) without committing the change. Returns nil on success, a
// descriptive error otherwise.
func (b *Bindings) TestMonitoolURL(candidate string) error {
	if err := validateMonitoolURL(candidate); err != nil {
		return err
	}
	creds, ok, _ := b.app.secrets.Load()
	if !ok || creds.Token == "" {
		return errors.New("not registered yet — finish onboarding first")
	}
	cfg := b.app.cfg.Get()
	if err := b.probeMonitool(candidate, cfg.CertPinSHA256, creds.Token); err != nil {
		return fmt.Errorf("could not reach Monitool at %s: %w", candidate, err)
	}
	return nil
}

// probeMonitool spins up a throwaway *api.Client (no lockout hook,
// short timeout) pointed at `candidate` and performs one /poll call
// using `token`. Success means the URL is reachable, is a Monitool
// instance, and accepts the current token. Any non-2xx or transport
// error is returned to the caller verbatim.
func (b *Bindings) probeMonitool(candidate, certPin, token string) error {
	candidate = strings.TrimSpace(candidate)
	client, err := api.New(api.Config{
		BaseURL:       candidate,
		CertPinSHA256: certPin,
		Token:         token,
		HTTPTimeout:   15 * time.Second,
	})
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(b.bgCtx(), 20*time.Second)
	defer cancel()
	_, err = client.Poll(ctx, "")
	return err
}

// validateMonitoolURL enforces a minimal syntactic check so we fail
// fast on obvious typos before any network call.
func validateMonitoolURL(raw string) error {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return errors.New("monitoolUrl is required")
	}
	u, err := url.Parse(raw)
	if err != nil {
		return fmt.Errorf("invalid url: %w", err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return errors.New("url must start with http:// or https://")
	}
	if u.Host == "" {
		return errors.New("url is missing a host")
	}
	return nil
}

// PickFolder opens the native folder picker via the Wails runtime.
func (b *Bindings) PickFolder() (string, error) {
	if b.app.ctx == nil {
		return "", errors.New("ui not ready")
	}
	return wruntime.OpenDirectoryDialog(b.app.ctx, wruntime.OpenDialogOptions{
		Title: "Choose download folder",
	})
}

// --- Per-server overrides ---------------------------------------------------

// GetServerOverrides returns every per-server override row.
func (b *Bindings) GetServerOverrides() ([]storage.ServerOverride, error) {
	return b.app.db.Overrides.All()
}

// SetServerOverride writes (or updates) a single override and
// triggers a retention sweep. The override only affects the daily tier
// (per the plan — weekly + yearly tiers are global); the sweep reads
// the new override on the next pass.
func (b *Bindings) SetServerOverride(o storage.ServerOverride) error {
	if err := b.app.db.Overrides.Upsert(o); err != nil {
		return err
	}
	return b.app.retention.ApplyPolicyChange(b.bgCtx())
}

// ClearServerOverride removes a server's override and triggers a
// retention sweep so the global daily window applies again.
func (b *Bindings) ClearServerOverride(serverID int) error {
	if err := b.app.db.Overrides.Delete(serverID); err != nil {
		return err
	}
	return b.app.retention.ApplyPolicyChange(b.bgCtx())
}

// --- Dashboard / data -------------------------------------------------------

// DashboardSummary is the headline counter set on the home screen.
type DashboardSummary struct {
	QueuePending     int    `json:"queuePending"`
	QueueDownloading int    `json:"queueDownloading"`
	QueueFailed      int    `json:"queueFailed"`
	DownloadedToday  int    `json:"downloadedToday"`
	FailedToday      int    `json:"failedToday"`
	TotalStoredBytes int64  `json:"totalStoredBytes"`
	BootedAt         string `json:"bootedAt"`
}

// GetDashboardSummary fans out a few cheap queries.
func (b *Bindings) GetDashboardSummary() (DashboardSummary, error) {
	out := DashboardSummary{BootedAt: time.Now().Format(time.RFC3339)}

	all, err := b.app.db.Queue.List()
	if err != nil {
		return out, err
	}
	for _, q := range all {
		switch q.State {
		case storage.QueueQueued:
			out.QueuePending++
		case storage.QueueDownloading, storage.QueueVerifying, storage.QueueConfirming:
			out.QueueDownloading++
		case storage.QueueFailed:
			out.QueueFailed++
		}
	}
	out.DownloadedToday, _ = b.app.db.History.CountByOutcomeToday(storage.OutcomeSuccess)
	out.FailedToday, _ = b.app.db.History.CountByOutcomeToday(storage.OutcomeFailed)
	out.TotalStoredBytes, _ = b.app.db.History.TotalSizeBytes()
	return out, nil
}

// GetServers returns the cached server table for the GUI. If
// `forceRefresh` is true (or the cache is empty), we refetch first.
func (b *Bindings) GetServers(forceRefresh bool) ([]api.ServerRow, error) {
	if forceRefresh {
		if err := b.app.servers.Refresh(b.bgCtx()); err != nil {
			b.app.log.Warn("servers refresh failed; serving cache")
		}
	}
	cached, err := b.app.db.Servers.All()
	if err != nil {
		return nil, err
	}
	rows := make([]api.ServerRow, 0, len(cached))
	for _, c := range cached {
		var row api.ServerRow
		if err := json.Unmarshal([]byte(c.PayloadJSON), &row); err != nil {
			continue
		}
		rows = append(rows, row)
	}
	return rows, nil
}

// GetQueue returns every active row (anything not completed).
func (b *Bindings) GetQueue() ([]storage.QueueItem, error) {
	return b.app.db.Queue.List()
}

// GetHistory returns history rows for the UI, newest first.
func (b *Bindings) GetHistory(f storage.HistoryFilter) ([]storage.HistoryItem, error) {
	return b.app.db.History.List(f)
}

// GetConnectionStatus is the structured payload for the header status pill.
func (b *Bindings) GetConnectionStatus() discovery.Status {
	return b.app.discovery.Status()
}

// GetServerSummary returns the latest /poll summary so the Manual Sync
// UI can show server-side counters (pending on server, downloaded today
// from the server's perspective, etc.) and "last polled at" without
// having to issue a fresh API call on every UI render.
func (b *Bindings) GetServerSummary() discovery.ServerSummary {
	return b.app.discovery.ServerSummary()
}

// --- Manual actions ---------------------------------------------------------

// ForcePoll triggers an immediate /poll. The UI uses this for the
// "Sync now" button.
func (b *Bindings) ForcePoll() error {
	return b.app.discovery.ForcePoll(b.bgCtx())
}

// RefreshServers refetches /api/collector/servers.
func (b *Bindings) RefreshServers() error {
	return b.app.servers.Refresh(b.bgCtx())
}

// RefreshInventory posts the current on-disk backup list to Monitool.
func (b *Bindings) RefreshInventory() error {
	return b.app.inventory.Sync(b.bgCtx())
}

// RetryDownload puts a failed row back into the work loop, clearing
// the lifetime attempts counter and the retry backoff so it is
// available immediately. This is the operator's escape hatch when a
// backup has hit MaxAttempts and ClaimNext would otherwise skip it.
func (b *Bindings) RetryDownload(backupID string) error {
	return b.app.db.Queue.ResetForRetry(backupID)
}

// CancelDownload aborts an in-flight download.
func (b *Bindings) CancelDownload(backupID string) error {
	return b.app.downloader.CancelDownload(backupID)
}

// RunRetentionNow forces a retention sweep immediately (including purge,
// even during the post-startup grace window).
func (b *Bindings) RunRetentionNow() error {
	return b.app.retention.RunOnceForced(b.bgCtx())
}

// RunReconcileNow forces a reconcile sweep immediately.
func (b *Bindings) RunReconcileNow() error {
	return b.app.reconcile.RunOnce(b.bgCtx())
}

// OpenAppFolder opens the application data folder in the OS file manager.
func (b *Bindings) OpenAppFolder() error {
	return platform.OpenWithDefaultApp(b.app.paths.Root)
}

// OpenDownloadFolder opens the download folder in the OS file manager.
func (b *Bindings) OpenDownloadFolder() error {
	return platform.OpenWithDefaultApp(b.app.cfg.Get().DownloadPath)
}

// OpenInExplorer reveals the file at `path` in the OS file manager
// (selected on Windows, highlighted in Finder on macOS, folder opened
// on Linux). Used by the Servers screen on each downloaded backup row.
func (b *Bindings) OpenInExplorer(path string) error {
	if path == "" {
		return errors.New("openInExplorer: empty path")
	}
	return platform.RevealInFileManager(path)
}

// OpenFile launches the file at `path` with whatever application the
// OS has associated with its extension (e.g. WinRAR or the built-in
// zip viewer for .zip on Windows). For directories the file manager
// opens. Used by the Servers screen "Open" button.
func (b *Bindings) OpenFile(path string) error {
	if path == "" {
		return errors.New("openFile: empty path")
	}
	return platform.OpenWithDefaultApp(path)
}

// ServerBackupsResult bundles the downloaded history rows and the
// effective retention policy for one server, so the UI can show both
// without a second round trip.
//
// Each row in Items is annotated with its current retention tier
// ("daily" | "weekly" | "yearly" | "expired") via HistoryItem.Tier.
// The annotation is computed in-memory by re-running the classifier
// on every call — it intentionally does not consult the database's
// retention_expires_at field because that lags behind config changes
// until the next scheduled retention sweep, and the UI wants the *currently
// configured* policy to be reflected immediately.
type ServerBackupsResult struct {
	Items                  []storage.HistoryItem `json:"items"`
	EffectiveRetentionDays int                   `json:"effectiveRetentionDays"`
	WeeklyRetentionCount   int                   `json:"weeklyRetentionCount"`
	YearlyRetentionSlots   int                   `json:"yearlyRetentionSlots"`
	HasOverride            bool                  `json:"hasOverride"`
	TotalCount             int                   `json:"totalCount"`
}

// GetServerBackups returns the most recent downloaded backups for a
// server. `limit` 0 means "all" (capped to 1000). The result also
// carries the server's effective retention so the UI can show e.g.
// "Keeps last 30 days (default)" without a separate query, and tags
// every row with the retention tier currently keeping it alive.
func (b *Bindings) GetServerBackups(serverID int, limit int) (ServerBackupsResult, error) {
	out := ServerBackupsResult{}
	items, err := b.app.db.History.ListForServer(serverID, limit, true)
	if err != nil {
		return out, err
	}

	cfg := b.app.cfg.Get()
	def := cfg.DefaultRetentionDays
	eff, err := b.app.db.Overrides.EffectiveRetentionDays(serverID, def)
	if err != nil {
		return out, err
	}

	// Tier annotation: re-run the classifier on the rows we just
	// fetched. The classifier expects rows ordered newest-first by
	// BackupCreatedAt — ListForServer already does that (it orders
	// by COALESCE(backup_created_at, downloaded_at) DESC), but it
	// only returns *non-purged* rows. Purged rows in `items` (when
	// limit ≥ totalCount and there are some still in the audit
	// trail) carry no tier and the UI labels them as purged.
	onDisk := make([]storage.HistoryItem, 0, len(items))
	for _, it := range items {
		if it.PurgedAt == nil && it.FilePath != "" {
			onDisk = append(onDisk, it)
		}
	}
	res := retention.Classify(onDisk, retention.TierConfig{
		DailyDays:   eff,
		WeeklyCount: cfg.WeeklyRetentionCount,
		YearlySlots: cfg.YearlyRetentionSlots,
	}, time.Now())
	for i := range items {
		switch {
		case items[i].PurgedAt != nil:
			// no tier — the file is gone
		case items[i].FilePath == "":
			// no tier — never landed on disk
		default:
			if t, ok := res.TierByID[items[i].ID]; ok {
				items[i].Tier = t
			} else {
				items[i].Tier = retention.TierExpired
			}
		}
	}

	out.Items = items
	out.TotalCount = len(items)
	out.EffectiveRetentionDays = eff
	out.WeeklyRetentionCount = cfg.WeeklyRetentionCount
	out.YearlyRetentionSlots = cfg.YearlyRetentionSlots
	out.HasOverride = eff != def
	return out, nil
}

// GetServerPendingBackups returns queue rows (anything not yet
// downloaded — queued, downloading, failed) for one server so the
// Servers screen can show a Pending tab next to Downloaded.
func (b *Bindings) GetServerPendingBackups(serverID int) ([]storage.QueueItem, error) {
	all, err := b.app.db.Queue.List()
	if err != nil {
		return nil, err
	}
	out := make([]storage.QueueItem, 0, len(all))
	for _, q := range all {
		if q.ServerID != serverID {
			continue
		}
		// Completed rows are deleted by the downloader once they
		// reach history; revoked rows are not actionable. The
		// remaining states (queued, downloading, verifying,
		// confirming, failed) are what an operator calls "pending".
		if q.State == storage.QueueCompleted || q.State == storage.QueueRevoked {
			continue
		}
		out = append(out, q)
	}
	return out, nil
}

// bgCtx returns a short-lived background context — Wails methods get
// no ctx parameter, so we derive one from the app's startup context if
// available, else context.Background.
func (b *Bindings) bgCtx() context.Context {
	if b.app.ctx != nil {
		return b.app.ctx
	}
	return context.Background()
}
