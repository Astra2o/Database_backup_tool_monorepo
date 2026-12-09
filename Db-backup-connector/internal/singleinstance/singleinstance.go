// Package singleinstance guards against launching multiple connector
// processes when the operator double-clicks the shortcut while a
// headless instance is already running in the background.
package singleinstance

// ID must stay in sync with options.SingleInstanceLock.UniqueId in main.go
// and with Wails' internal naming: "wails-app-" + ID + "-siw" etc.
const ID = "io.ekbackup.connector.singleinstance"

// MainWindowTitle must match options.App.Title in main.go — used when
// forwarding a second launch to the running instance.
const MainWindowTitle = "EK Backup Connector"

// ActivateExisting checks whether another connector process already
// holds the Wails single-instance mutex. When it does, we forward the
// launch to that process (which shows its window) and exit immediately
// without opening SQLite or starting background services.
//
// This runs before app.New() so a failed shortcut click cannot leave a
// zombie process that fights the real instance for the database.
func ActivateExisting(uniqueID string) {
	activateExisting(uniqueID)
}
