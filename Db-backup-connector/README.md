# DB Backup Collector

Phase-1 desktop **Connector** for the Monitool database-backup platform.
Single Windows binary (`collector.exe`) built with **Go + Wails v2 +
React + TypeScript + Tailwind**.

> Read [`PLAN.md`](./PLAN.md) for the architectural overview.
> Wire protocol is in [`docs/requirements/connectors/`](./docs/requirements/connectors/).

---

## Features

- **One-time registration** via activation key issued by Monitool admin.
- **Dual-channel discovery** — SSE push (low latency) + 2-minute polling
  fallback (correct on flaky office networks).
- **Parallel downloads** (1–6, configurable) with HTTP Range resume,
  per-attempt retry, SHA-256 verification, idempotent confirm.
- **Per-server retention overrides** — global default (30 days) with
  per-server custom days from the Servers screen (e.g. 7 d for staging,
  90 d for production).
- **Live progress** in the UI via the Wails event bus (no polling on the
  React side).
- **Background services** — discovery, downloader pool, hourly retention
  sweep, 5-min reconcile loop (stuck rows, orphan `.part` files).
- **Credentials encrypted on disk** with Windows DPAPI (current user
  scope); AES-GCM fallback on macOS / Linux.
- **Pure-Go SQLite** (`modernc.org/sqlite`) — no CGO toolchain required.

---

## Folder layout

```
.
├── PLAN.md                     – architecture cheat-sheet
├── main.go / app.go            – Wails entry + facade
├── wails.json
├── internal/                   – Go backend (config, storage, api, services)
├── frontend/                   – React + Vite + Tailwind UI
└── docs/requirements/connectors/  – upstream wire-protocol docs
```

Full structure described in `PLAN.md`.

---

## Build prerequisites

| Tool        | Version          | Install                                                                 |
| ----------- | ---------------- | ----------------------------------------------------------------------- |
| Go          | 1.22+            | <https://go.dev/dl/>                                                    |
| Node.js     | 20+              | <https://nodejs.org/>                                                   |
| Wails CLI   | 2.10.1+          | `go install github.com/wailsapp/wails/v2/cmd/wails@v2.10.1`             |
| WebView2    | runtime          | Pre-installed on Windows 10/11 (used at runtime by the built binary)    |

Verify Wails environment:

```powershell
wails doctor
```

---

## Develop (hot reload)

```powershell
wails dev
```

This launches the Go backend and a Vite dev server on
<http://localhost:5173>; the Wails window points at it for hot reload.

---

## Build the production binary

```powershell
wails build -ldflags="-s -w" -trimpath
# Output: build\bin\collector.exe
```

If you don't have Wails CLI handy, you can still build a development-grade
binary with vanilla Go (it uses the same `main.go` entry point):

```powershell
cd frontend; npm install; npm run build; cd ..
go build -ldflags="-s -w" -trimpath -o build\collector.exe .
```

---

## First run

1. Launch `collector.exe`.
2. Onboarding screen appears — enter:
   - Monitool URL (e.g. `https://monitool.example.com`).
   - Activation key from Monitool (`COL-XXXX-XXXX-XXXX`).
   - Machine name (defaults to hostname).
3. After registration, background services start automatically:
   - SSE listener
   - 2-minute polling
   - Download workers (`parallelDownloads` config — default 2)
   - Hourly retention sweep
   - 5-minute reconcile loop
4. If `autoStartOnLogin` is true (the default), a value is written to
   `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` so the
   connector launches automatically at every Windows login.

---

## Headless autostart (Windows)

The connector runs as a normal desktop app, but at every login it
should start its background services **silently** without popping a
window. That is achieved by registering the binary under the per-user
Windows Run key with a `--headless` flag.

### Launch modes

```powershell
collector.exe              # User-initiated launch — window visible
collector.exe --headless   # Boot-time launch — window stays hidden,
                           # services still start, system tray-less
                           # operation. Re-running the shortcut while
                           # this instance is alive pops the window
                           # via SingleInstanceLock.
```

`HideWindowOnClose: true` means clicking the X on the window only
hides it; backend services keep running. Use **Settings → Quit
collector** to actually stop the process.

### Verify autostart is registered

```powershell
reg query "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v DbBackupCollector
```

Expected output:

```text
HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Run
    DbBackupCollector    REG_SZ    "C:\path\to\collector.exe" --headless
```

The same information is shown in **Settings → App → Start silently
with Windows** along with a drift warning when the exe has moved
since the value was written (typical after an in-place upgrade —
clicking Save changes re-writes the path).

### Disable autostart

Toggle off in **Settings → App** and Save, or:

```powershell
reg delete "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v DbBackupCollector /f
```

`Reset registration` and `Uninstall` (from inside the app) also drop
the Run-key entry so a deactivated connector never relaunches itself.

---

## Per-server retention

Default retention applies globally (default **30 days**). To override:

1. Open the **Servers** screen.
2. Click the pencil icon next to a server row.
3. Switch retention to **Custom**, set days (e.g. 7 for staging, 90 for
   prod), optionally override priority, save.

Changes take effect immediately — the retention service recomputes
`retention_expires_at` for every history row of that server and runs a
sweep.

---

## On-disk layout

```
%APPDATA%\DbBackupCollector\
├── config.json            – user-editable settings
├── credentials.dat        – DPAPI-encrypted JWT + collectorId
├── data\collector.db      – queue, history, overrides, cached server list
├── downloads\<Server>\    – downloaded .zip files (organised by server)
└── logs\collector-*.log   – daily rotating logs (14 days)
```

---

## Configurable settings

| Setting                        | Default  | Notes                                                  |
| ------------------------------ | -------- | ------------------------------------------------------ |
| `monitoolUrl`                  | —        | Set during onboarding; editable in Settings           |
| `downloadPath`                 | `<appdata>/downloads` | Native folder picker                       |
| `pollIntervalSeconds`          | 120      | 30 – 900                                               |
| `parallelDownloads`            | 2        | 1 – 6 (live restarts the worker pool)                  |
| `maxAttempts`                  | 5        | Per-backup retry cap                                    |
| `sseEnabled`                   | true     | Toggle to force polling-only mode                       |
| `defaultRetentionDays`         | 30       | Global default; per-server overrides on Servers screen |
| `minFreeDiskGB`                | 5        | Pauses downloads if free space drops below             |
| `autoStartOnLogin`             | true     | Windows Run-key startup                                 |
| `notificationsEnabled`         | true     | OS toast on completion / failure                        |
| `certPinSha256`                | empty    | Optional fingerprint pin for self-signed Monitool       |
| `organiseByServer`             | true     | Save to `<root>/<server>/<file>.zip`                   |
| `debugLogging`                 | false    | Verbose log file (restart required)                     |

---

## Architecture in three sentences

The connector runs **three independent loops**: a Discovery loop that
unions SSE pushes with 2-minute polling, a Downloader worker pool that
drains the local queue with HTTP Range resume + SHA verification, and a
Reconcile loop that scrubs stuck rows and orphan files every 5 minutes.
All state lives in a local SQLite database; the on-disk schema and the
ledger transitions are idempotent so a crash at any point leaves the
queue in a recoverable state. The Wails layer is a thin facade — it
binds the React UI to typed Go methods and forwards backend events
(progress, status, completion) over the Wails event channel.

---

## Out of scope (Phase 1)

- End-to-end encryption of stored zips.
- Connector-to-connector P2P transfer.
- Wake-on-LAN to bring offline connectors online.
- Multi-Monitool federation from a single binary.

See `docs/requirements/connectors/phase-1.md` for the deferred list.
