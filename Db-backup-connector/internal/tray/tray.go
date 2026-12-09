// Package tray hosts the Windows notification-area icon used when the
// operator closes the main window. Background services keep running;
// the window is hidden from the taskbar and restored from the tray.
package tray

import "context"

// Manager owns the notification-area icon lifecycle.
type Manager struct {
	ctx    context.Context
	onQuit func()
	onSync func()
}

// New returns a tray manager. Call Start from Wails OnStartup.
func New() *Manager { return &Manager{} }

// Start spins up the notification-area icon. Left-click opens the
// dashboard; right-click shows Open, Sync, and Stop. onQuit fully
// stops the connector; onSync triggers an immediate server sync.
func (m *Manager) Start(ctx context.Context, onQuit, onSync func()) {
	m.ctx = ctx
	m.onQuit = onQuit
	m.onSync = onSync
	startPlatform(m)
}

// HideToTray hides the main window and removes it from the taskbar.
func (m *Manager) HideToTray(ctx context.Context) {
	hideToTrayPlatform(ctx)
}

// ShowFromTray restores the main window from the notification area.
func (m *Manager) ShowFromTray(ctx context.Context) {
	showFromTrayPlatform(ctx)
}
