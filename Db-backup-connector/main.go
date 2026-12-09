package main

import (
	"context"
	"embed"
	"flag"
	"log"
	"time"

	"github.com/dbbackuptool/collector/internal/app"
	"github.com/dbbackuptool/collector/internal/singleinstance"
	"github.com/dbbackuptool/collector/internal/tray"
	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
	"github.com/wailsapp/wails/v2/pkg/options/windows"
)

//go:embed all:frontend/dist
var assets embed.FS

// HeadlessFlag is the literal CLI flag stored in the Windows Run key.
// Exporting the spelling here so the autostart layer can reuse it and
// we never drift between "what we register" and "what we parse".
const HeadlessFlag = "--headless"

func main() {
	// Two launch modes share the same binary:
	//   ek-backup-connector.exe              — user opened the shortcut.
	//                                          Window visible, services
	//                                          start as usual.
	//   ek-backup-connector.exe --headless   — Windows Run-key launched
	//                                          us at login. Window stays
	//                                          hidden, but services still
	//                                          start because Wails fires
	//                                          OnStartup even when the
	//                                          window is invisible.
	// The user can pop the window open at any time by double-clicking
	// the shortcut again — SingleInstanceLock below forwards the second
	// launch to the running instance.
	var headless bool
	flag.BoolVar(&headless, "headless", false, "Start with the window hidden (used by Windows autostart)")
	flag.Parse()

	// Before touching SQLite or starting services, bail out if another
	// connector is already running. Wails' built-in guard runs too late
	// (after app.New) and leaves zombie processes when its FindWindow
	// race loses — see activate_windows.go for details.
	singleinstance.ActivateExisting(singleinstance.ID)

	application, err := app.New()
	if err != nil {
		log.Fatalf("collector: failed to initialise application: %v", err)
	}

	trayMgr := tray.New()

	err = wails.Run(&options.App{
		Title:             singleinstance.MainWindowTitle,
		Width:             1280,
		Height:            820,
		MinWidth:          1024,
		MinHeight:         680,
		DisableResize:     false,
		Fullscreen:        false,
		// Closing the window hides it to the notification-area tray
		// (not the taskbar). Background services keep running until
		// the operator chooses Quit from the tray menu or Settings.
		HideWindowOnClose: false,
		// StartHidden: the window is created but never shown on this
		// boot. Services still start because Wails calls OnStartup
		// either way. We only enable it in --headless mode so a
		// user-initiated launch always pops the window.
		StartHidden: headless,
		// SingleInstanceLock: when a second collector.exe is launched
		// (typically the user double-clicking the shortcut while the
		// headless instance is already running), Wails delivers the
		// second-instance event to us and exits the second process.
		// We use that event to show the hidden window of the first.
		SingleInstanceLock: &options.SingleInstanceLock{
			UniqueId: singleinstance.ID,
			OnSecondInstanceLaunch: func(_ options.SecondInstanceData) {
				go func() {
					for range 30 {
						ctx := application.Ctx()
						if ctx != nil {
							trayMgr.ShowFromTray(ctx)
							return
						}
						time.Sleep(100 * time.Millisecond)
					}
				}()
			},
		},
		AssetServer: &assetserver.Options{
			Assets: assets,
		},
		BackgroundColour: &options.RGBA{R: 17, G: 24, B: 39, A: 1},
		OnStartup: func(ctx context.Context) {
			application.Startup(ctx)
			trayMgr.Start(ctx,
				func() { _ = application.Bindings().QuitApp() },
				func() {
					go func() {
						_ = application.Bindings().ForcePoll()
						_ = application.Bindings().RefreshServers()
					}()
				},
			)
		},
		OnBeforeClose: func(ctx context.Context) (prevent bool) {
			trayMgr.HideToTray(ctx)
			return true
		},
		OnShutdown: func(ctx context.Context) {
			application.Shutdown(ctx)
		},
		Bind: []interface{}{
			application.Bindings(),
		},
		Windows: &windows.Options{
			WebviewIsTransparent:              false,
			WindowIsTranslucent:               false,
			DisableWindowIcon:                 false,
			DisableFramelessWindowDecorations: false,
		},
	})
	if err != nil {
		log.Fatalf("collector: %v", err)
	}
}
