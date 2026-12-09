//go:build windows

package tray

import (
	"context"
	_ "embed"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"syscall"
	"unsafe"

	wruntime "github.com/wailsapp/wails/v2/pkg/runtime"

	"github.com/dbbackuptool/collector/internal/singleinstance"
)

//go:embed icon.ico
var iconICO []byte

const (
	swHide = 0
	swShow = 5

	gwlExstyle     = -20
	wsExAppwindow  = 0x00040000
	wsExToolwindow = 0x00000080

	wmUser       = 0x0400
	wmTrayIcon   = wmUser + 1
	wmLButtonUp  = 0x0202
	wmRButtonUp  = 0x0205
	wmCommand    = 0x0111
	wmDestroy    = 0x0002

	nimAdd    = 0x00000000
	nimDelete = 0x00000002
	nifMessage = 0x00000001
	nifIcon    = 0x00000002
	nifTip     = 0x00000004

	mfString       = 0x00000000
	mfSeparator    = 0x00000800
	tpmRightButton = 0x0002
	tpmReturnCmd   = 0x0100

	menuOpenID = 1001
	menuSyncID = 1002
	menuStopID = 1003

	lrLoadFromFile = 0x00000010
	lrDefaultSize  = 0x00000040
	imageIcon      = 1
)

var (
	user32                  = syscall.NewLazyDLL("user32.dll")
	shell32                 = syscall.NewLazyDLL("shell32.dll")
	kernel32                = syscall.NewLazyDLL("kernel32.dll")
	procFindWindowW         = user32.NewProc("FindWindowW")
	procShowWindowW         = user32.NewProc("ShowWindow")
	procGetWindowLongW      = user32.NewProc("GetWindowLongW")
	procSetWindowLongW      = user32.NewProc("SetWindowLongW")
	procSetForegroundWindow = user32.NewProc("SetForegroundWindow")
	procDefWindowProcW      = user32.NewProc("DefWindowProcW")
	procRegisterClassExW    = user32.NewProc("RegisterClassExW")
	procCreateWindowExW     = user32.NewProc("CreateWindowExW")
	procDestroyWindow       = user32.NewProc("DestroyWindow")
	procGetMessageW         = user32.NewProc("GetMessageW")
	procTranslateMessage    = user32.NewProc("TranslateMessage")
	procDispatchMessageW    = user32.NewProc("DispatchMessageW")
	procPostQuitMessage     = user32.NewProc("PostQuitMessage")
	procLoadImageW          = user32.NewProc("LoadImageW")
	procCreatePopupMenu     = user32.NewProc("CreatePopupMenu")
	procAppendMenuW         = user32.NewProc("AppendMenuW")
	procTrackPopupMenu      = user32.NewProc("TrackPopupMenu")
	procDestroyMenu         = user32.NewProc("DestroyMenu")
	procGetCursorPos        = user32.NewProc("GetCursorPos")
	procShellNotifyIconW    = shell32.NewProc("Shell_NotifyIconW")
	procGetModuleHandleW    = kernel32.NewProc("GetModuleHandleW")
)

type wndClassEx struct {
	size       uint32
	style      uint32
	wndProc    uintptr
	clsExtra   int32
	wndExtra   int32
	instance   syscall.Handle
	icon       syscall.Handle
	cursor     syscall.Handle
	background syscall.Handle
	menuName   *uint16
	className  *uint16
	iconSm     syscall.Handle
}

type notifyIconData struct {
	size              uint32
	hwnd              syscall.Handle
	id                uint32
	flags             uint32
	callbackMessage   uint32
	icon              syscall.Handle
	tip               [128]uint16
	state             uint32
	stateMask         uint32
	info              [256]uint16
	timeout           uint32
	infoTitle         [64]uint16
	infoFlags         uint32
	guidItem          syscall.GUID
	balloonIcon       syscall.Handle
}

type point struct {
	x int32
	y int32
}

type msg struct {
	hwnd    syscall.Handle
	message uint32
	wParam  uintptr
	lParam  uintptr
	time    uint32
	pt      point
}

var (
	trayOnce    sync.Once
	trayMgr     *Manager
	trayHWND    syscall.Handle
	trayIcon    syscall.Handle
	trayIconPath string
)

const trayClassName = "EkBackupConnectorTrayWnd"

func startPlatform(m *Manager) {
	trayMgr = m
	trayOnce.Do(func() {
		go runTrayMessageLoop(m)
	})
}

func runTrayMessageLoop(m *Manager) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	iconPath, iconHandle := loadTrayIcon()
	trayIconPath = iconPath
	trayIcon = iconHandle

	instance, _, _ := procGetModuleHandleW.Call(0)
	className := syscall.StringToUTF16Ptr(trayClassName)

	wndProc := syscall.NewCallback(trayWndProc)
	var wc wndClassEx
	wc.size = uint32(unsafe.Sizeof(wc))
	wc.wndProc = wndProc
	wc.instance = syscall.Handle(instance)
	wc.className = className
	procRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc)))

	hwnd, _, _ := procCreateWindowExW.Call(
		0,
		uintptr(unsafe.Pointer(className)),
		0,
		0,
		0, 0, 0, 0,
		^uintptr(2), // HWND_MESSAGE
		0,
		instance,
		0,
	)
	trayHWND = syscall.Handle(hwnd)

	var nid notifyIconData
	nid.size = uint32(unsafe.Sizeof(nid))
	nid.hwnd = trayHWND
	nid.id = 1
	nid.flags = nifMessage | nifIcon | nifTip
	nid.callbackMessage = wmTrayIcon
	nid.icon = trayIcon
	copy(nid.tip[:], syscall.StringToUTF16("EK Backup Connector — click to open, right-click for menu"))

	procShellNotifyIconW.Call(nimAdd, uintptr(unsafe.Pointer(&nid)))

	var message msg
	for {
		ret, _, _ := procGetMessageW.Call(
			uintptr(unsafe.Pointer(&message)),
			0, 0, 0,
		)
		if ret == 0 || ret == ^uintptr(0) {
			break
		}
		procTranslateMessage.Call(uintptr(unsafe.Pointer(&message)))
		procDispatchMessageW.Call(uintptr(unsafe.Pointer(&message)))
	}

	nid.flags = 0
	procShellNotifyIconW.Call(nimDelete, uintptr(unsafe.Pointer(&nid)))
	if trayIcon != 0 {
		syscall.CloseHandle(trayIcon)
	}
}

func trayWndProc(hwnd syscall.Handle, message uint32, wParam, lParam uintptr) uintptr {
	switch message {
	case wmTrayIcon:
		switch lParam {
		case wmLButtonUp:
			if trayMgr != nil && trayMgr.ctx != nil {
				trayMgr.ShowFromTray(trayMgr.ctx)
			}
		case wmRButtonUp:
			showTrayContextMenu(hwnd)
		}
		return 0
	case wmCommand:
		handleTrayMenuCommand(wParam & 0xffff)
		return 0
	case wmDestroy:
		procPostQuitMessage.Call(0)
		return 0
	}
	r, _, _ := procDefWindowProcW.Call(uintptr(hwnd), uintptr(message), wParam, lParam)
	return r
}

func showTrayContextMenu(hwnd syscall.Handle) {
	menu, _, _ := procCreatePopupMenu.Call()
	if menu == 0 {
		return
	}
	defer procDestroyMenu.Call(menu)

	openLabel, _ := syscall.UTF16PtrFromString("Open dashboard")
	syncLabel, _ := syscall.UTF16PtrFromString("Sync now")
	stopLabel, _ := syscall.UTF16PtrFromString("Stop background process")

	procAppendMenuW.Call(menu, mfString, menuOpenID, uintptr(unsafe.Pointer(openLabel)))
	procAppendMenuW.Call(menu, mfString, menuSyncID, uintptr(unsafe.Pointer(syncLabel)))
	procAppendMenuW.Call(menu, mfSeparator, 0, 0)
	procAppendMenuW.Call(menu, mfString, menuStopID, uintptr(unsafe.Pointer(stopLabel)))

	var pt point
	procGetCursorPos.Call(uintptr(unsafe.Pointer(&pt)))
	procSetForegroundWindow.Call(uintptr(hwnd))
	cmd, _, _ := procTrackPopupMenu.Call(
		menu,
		tpmRightButton|tpmReturnCmd,
		uintptr(pt.x),
		uintptr(pt.y),
		0,
		uintptr(hwnd),
		0,
	)
	if cmd != 0 {
		handleTrayMenuCommand(cmd)
	}
}

func handleTrayMenuCommand(cmd uintptr) {
	if trayMgr == nil {
		return
	}
	switch cmd {
	case menuOpenID:
		if trayMgr.ctx != nil {
			trayMgr.ShowFromTray(trayMgr.ctx)
		}
	case menuSyncID:
		if trayMgr.onSync != nil {
			trayMgr.onSync()
		}
	case menuStopID:
		if trayMgr.onQuit != nil {
			trayMgr.onQuit()
		}
		procPostQuitMessage.Call(0)
	}
}

func loadTrayIcon() (string, syscall.Handle) {
	if len(iconICO) == 0 {
		return "", 0
	}
	dir := os.TempDir()
	path := filepath.Join(dir, "ek-backup-connector-tray.ico")
	if err := os.WriteFile(path, iconICO, 0o600); err != nil {
		return "", 0
	}
	pathPtr, _ := syscall.UTF16PtrFromString(path)
	icon, _, _ := procLoadImageW.Call(
		0,
		uintptr(unsafe.Pointer(pathPtr)),
		imageIcon,
		0, 0,
		lrLoadFromFile|lrDefaultSize,
	)
	return path, syscall.Handle(icon)
}

func hideToTrayPlatform(ctx context.Context) {
	wruntime.WindowHide(ctx)
	if hwnd := mainWindowHWND(); hwnd != 0 {
		style := getWindowLong(hwnd, gwlExstyle)
		style &^= wsExAppwindow
		style |= wsExToolwindow
		setWindowLong(hwnd, gwlExstyle, style)
		showWindow(hwnd, swHide)
	}
}

func showFromTrayPlatform(ctx context.Context) {
	if hwnd := mainWindowHWND(); hwnd != 0 {
		style := getWindowLong(hwnd, gwlExstyle)
		style &^= wsExToolwindow
		style |= wsExAppwindow
		setWindowLong(hwnd, gwlExstyle, style)
		showWindow(hwnd, swShow)
		procSetForegroundWindow.Call(hwnd)
	}
	wruntime.WindowUnminimise(ctx)
	wruntime.WindowShow(ctx)
}

func mainWindowHWND() uintptr {
	title := syscall.StringToUTF16Ptr(singleinstance.MainWindowTitle)
	r, _, _ := procFindWindowW.Call(0, uintptr(unsafe.Pointer(title)))
	return r
}

func getWindowLong(hwnd uintptr, index int) uintptr {
	r, _, _ := procGetWindowLongW.Call(hwnd, uintptr(index))
	return r
}

func setWindowLong(hwnd uintptr, index int, value uintptr) {
	procSetWindowLongW.Call(hwnd, uintptr(index), value)
}

func showWindow(hwnd uintptr, cmd int) {
	procShowWindowW.Call(hwnd, uintptr(cmd))
}
