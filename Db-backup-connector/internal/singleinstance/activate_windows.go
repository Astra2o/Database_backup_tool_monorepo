//go:build windows

package singleinstance

import (
	"encoding/json"
	"os"
	"syscall"
	"time"
	"unsafe"

	"github.com/wailsapp/wails/v2/pkg/options"
	"golang.org/x/sys/windows"
)

// Wails' hidden message-only window uses these suffixes — keep aligned
// with github.com/wailsapp/wails/v2/internal/frontend/desktop/windows.
const (
	wmCopyData                    = 0x004A
	wmcopydataSingleInstanceData  = 1542
	activateExistingMaxAttempts   = 50
	activateExistingRetryInterval = 100 * time.Millisecond
)

type copyDataStruct struct {
	dwData uintptr
	cbData uint32
	lpData uintptr
}

var (
	user32           = syscall.NewLazyDLL("user32.dll")
	procFindWindowW  = user32.NewProc("FindWindowW")
	procSendMessageW = user32.NewProc("SendMessageW")
)

func activateExisting(uniqueID string) {
	id := "wails-app-" + uniqueID
	mutexName := id + "sim"
	className := id + "-sic"
	windowName := id + "-siw"

	handle, err := windows.OpenMutex(windows.SYNCHRONIZE, false, windows.StringToUTF16Ptr(mutexName))
	if err != nil {
		// No other instance — this process should become the primary one.
		return
	}
	_ = windows.CloseHandle(handle)

	data := options.SecondInstanceData{Args: os.Args[1:]}
	data.WorkingDirectory, _ = os.Getwd()
	serialized, err := json.Marshal(data)
	if err != nil {
		os.Exit(0)
	}

	classPtr := windows.StringToUTF16Ptr(className)
	windowPtr := windows.StringToUTF16Ptr(windowName)

	for range activateExistingMaxAttempts {
		msgHwnd := findWindow(classPtr, windowPtr)
		if msgHwnd != 0 {
			sendCopyData(msgHwnd, serialized)
			os.Exit(0)
		}
		time.Sleep(activateExistingRetryInterval)
	}

	// Another instance holds the mutex but we could not reach its event
	// window (still booting or wedged). Exit anyway — spawning a full
	// second process corrupts SQLite and breaks SSE/downloads.
	os.Exit(0)
}

func findWindow(className, windowName *uint16) uintptr {
	r, _, _ := procFindWindowW.Call(
		uintptr(unsafe.Pointer(className)),
		uintptr(unsafe.Pointer(windowName)),
	)
	return r
}

func sendCopyData(hwnd uintptr, payload []byte) {
	text := string(payload)
	arrUtf16, err := syscall.UTF16FromString(text)
	if err != nil {
		return
	}

	pCopyData := &copyDataStruct{
		dwData: wmcopydataSingleInstanceData,
		cbData: uint32(len(arrUtf16)*2 + 1),
		lpData: uintptr(unsafe.Pointer(windows.StringToUTF16Ptr(text))),
	}

	procSendMessageW.Call(
		hwnd,
		wmCopyData,
		0,
		uintptr(unsafe.Pointer(pCopyData)),
	)
}
