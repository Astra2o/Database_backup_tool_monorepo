# Local Collector (Connector) — Implementation Plan

> Phase-1 desktop connector for Monitool. Single binary: `collector.exe`.
> Stack: **Go 1.22+ + Wails v2 + React + TypeScript + Tailwind**.

This plan is the contract between architecture and code. It supplements
the docs in `docs/requirements/connectors/` (which describe the wire
protocol). Anything specific to the **app on disk** lives here.

---

## 1. Output

A single signed Windows binary `collector.exe` (Wails packages the Go
backend + embedded React frontend + WebView2 host). The same source
tree builds on macOS and Linux via Wails — Windows-specific glue (DPAPI,
auto-start) lives behind build tags.

---

## 2. High-level architecture

```
┌──────────────────────────────────────────────────────────────────┐
│  collector.exe                                                    │
│                                                                   │
│  ┌────────────────────────────┐    ┌──────────────────────────┐  │
│  │   React + Tailwind UI      │◄──►│   Wails Bindings (Go)    │  │
│  │   (onboarding, dashboard,  │    │   internal/app/bindings  │  │
│  │   queue, history, settings)│    └────────────┬─────────────┘  │
│  └────────────────────────────┘                 │                 │
│                                                  ▼                 │
│  ┌──────────────────────────────────────────────────────────┐    │
│  │                  Application Coordinator                  │    │
│  │                   internal/app/app.go                     │    │
│  │  • Boots services in correct order                        │    │
│  │  • Graceful shutdown                                      │    │
│  └──────────────────────────────────────────────────────────┘    │
│                                                                   │
│  ┌──────────────────┐  ┌──────────────────┐  ┌──────────────┐    │
│  │  Discovery       │  │  Downloader      │  │  Retention   │    │
│  │  (SSE + Poller)  │──┤  Manager (pool)  │──┤  Service     │    │
│  └────────┬─────────┘  └─────────┬────────┘  └──────┬───────┘    │
│           │                       │                  │             │
│           ▼                       ▼                  ▼             │
│  ┌──────────────────────────────────────────────────────────┐    │
│  │                  SQLite (queue.db)                        │    │
│  │  queue • history • servers_cache • server_overrides       │    │
│  │  poll_state • app_settings                                │    │
│  └──────────────────────────────────────────────────────────┘    │
│                                                                   │
│  ┌──────────────────┐  ┌──────────────────┐  ┌──────────────┐    │
│  │  HTTP Client     │  │  Reconcile Loop  │  │  Event Bus   │    │
│  │  (api package)   │  │                  │  │              │    │
│  └──────────────────┘  └──────────────────┘  └──────────────┘    │
└──────────────────────────────────────────────────────────────────┘
```

### Three independent concurrent loops (per the architecture doc)

| Loop      | Cadence                        | Module                          |
| --------- | ------------------------------ | ------------------------------- |
| Discovery | SSE push + 2-min polling tick  | `internal/services/discovery`   |
| Download  | Worker pool, drains queue      | `internal/services/downloader`  |
| Reconcile | Every 5 min                    | `internal/services/reconcile`   |
| Retention | Hourly                         | `internal/services/retention`   |

---

## 3. Folder layout

```
.
├── PLAN.md                          ← this file
├── README.md                        ← build + run instructions
├── go.mod / go.sum
├── main.go                          ← Wails bootstrap
├── app.go                           ← Wails-facing facade (delegates to internal/app)
├── wails.json
├── build/
│   └── windows/                     ← .ico, manifest, info.json
├── docs/requirements/connectors/    ← (existing — wire protocol)
├── frontend/                        ← React + Vite + TS
│   ├── package.json
│   ├── vite.config.ts
│   ├── tailwind.config.ts
│   ├── postcss.config.js
│   ├── tsconfig.json
│   ├── index.html
│   └── src/
│       ├── main.tsx / App.tsx
│       ├── lib/  (api wrapper, format helpers, event hooks)
│       ├── components/ui/  (Button, Card, Input, Select, Switch, Badge, Table, Dialog, Toast)
│       ├── components/layout/  (Sidebar, Topbar, StatusPill)
│       ├── pages/  (onboarding, dashboard, servers, queue, history, settings)
│       └── hooks/  (use-status, use-queue, use-history, use-settings)
└── internal/
    ├── app/                         ← Application coordinator + Wails bindings
    ├── config/                      ← Config struct + JSON file + defaults
    ├── logger/                      ← zap-style logger with daily rotation
    ├── secrets/                     ← DPAPI (windows) + AES file (fallback)
    ├── platform/                    ← OS paths (%APPDATA%/Collector …)
    ├── events/                      ← EventBus → wails runtime emit
    ├── storage/                     ← SQLite open + migrations + repos
    ├── api/                         ← HTTP + SSE client to Monitool
    └── services/
        ├── registration/
        ├── discovery/
        ├── downloader/
        ├── retention/
        └── reconcile/
```

---

## 4. Persistence layout (on disk)

```
%APPDATA%\DbBackupCollector\
├── config.json                      monitoolUrl, machineName, downloadPath, …
├── credentials.dat                  DPAPI-sealed JWT + collectorId
├── data\
│   └── collector.db                 SQLite (queue, history, settings, overrides)
├── downloads\
│   ├── <serverName>\
│   │   ├── 2026-06-09_12-00.zip
│   │   └── 2026-06-09_12-00.zip.part
└── logs\
    └── collector-2026-06-09.log
```

Download path is user-configurable in Settings. Default is the
`downloads\` subdir alongside the DB. Files are organised by
`serverName/` so the operator can find them.

---

## 5. SQLite schema (collector.db)

```sql
CREATE TABLE queue (
  backup_id            TEXT PRIMARY KEY,
  server_id            INTEGER NOT NULL,
  server_name          TEXT    NOT NULL,
  project_label        TEXT,
  file_name            TEXT    NOT NULL,
  file_size            INTEGER NOT NULL,
  sha256               TEXT    NOT NULL,
  priority             TEXT    NOT NULL DEFAULT 'normal', -- high|normal|low
  state                TEXT    NOT NULL DEFAULT 'queued',
        -- queued|downloading|verifying|confirming|completed|failed|revoked
  bytes_done           INTEGER NOT NULL DEFAULT 0,
  attempts             INTEGER NOT NULL DEFAULT 0,
  last_error           TEXT,
  created_at_remote    INTEGER NOT NULL, -- backup createdAt epoch ms
  enqueued_at          INTEGER NOT NULL,
  started_at           INTEGER,
  completed_at         INTEGER,
  file_path            TEXT
);
CREATE INDEX idx_queue_state ON queue(state);

CREATE TABLE history (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  backup_id            TEXT    NOT NULL,
  server_id            INTEGER NOT NULL,
  server_name          TEXT    NOT NULL,
  file_name            TEXT    NOT NULL,
  file_size            INTEGER NOT NULL,
  sha256               TEXT    NOT NULL,
  file_path            TEXT,                              -- null after retention purge
  downloaded_at        INTEGER NOT NULL,
  duration_ms          INTEGER NOT NULL,
  outcome              TEXT    NOT NULL,                  -- success|failed|sha_mismatch|revoked
  error_message        TEXT,
  retention_expires_at INTEGER,                           -- null = never
  purged_at            INTEGER
);
CREATE INDEX idx_history_server ON history(server_id);
CREATE INDEX idx_history_retention ON history(retention_expires_at);

CREATE TABLE servers_cache (
  server_id            INTEGER PRIMARY KEY,
  payload_json         TEXT    NOT NULL,                  -- full row from API
  fetched_at           INTEGER NOT NULL
);

CREATE TABLE server_overrides (
  server_id            INTEGER PRIMARY KEY,
  retention_days       INTEGER,                           -- null = inherit default
  priority_override    TEXT,                              -- optional override
  notes                TEXT,
  updated_at           INTEGER NOT NULL
);

CREATE TABLE poll_state (
  k                    TEXT PRIMARY KEY,                  -- 'pending_hash','last_change_at'
  v                    TEXT
);

CREATE TABLE app_settings (
  k                    TEXT PRIMARY KEY,
  v                    TEXT NOT NULL
);
```

---

## 6. Configurable settings (Settings UI)

| Key                              | Default                              | Notes                                          |
| -------------------------------- | ------------------------------------ | ---------------------------------------------- |
| `monitool_url`                   | — (set during onboarding)            | HTTPS base URL                                 |
| `machine_name`                   | hostname                             | Sent on registration                            |
| `download_path`                  | `%APPDATA%/DbBackupCollector/downloads` | Operator-changeable; move-on-change supported  |
| `poll_interval_seconds`          | 120 (server-controlled, override)    | 30 .. 900                                       |
| `parallel_downloads`             | 2                                    | 1..6 — connector-side knob (server stays 1-at-a-time per ledger naturally) |
| `default_retention_days`         | 30                                   | Global retention                                |
| `min_free_disk_gb`               | 5                                    | Pause downloads if free disk under this        |
| `sse_enabled`                    | true                                 | Toggle to force polling-only mode              |
| `auto_start_on_login`            | true                                 | Windows startup registry entry                  |
| `cert_pin_sha256`                | empty                                | Optional fingerprint pin for self-signed certs |
| `notifications_enabled`          | true                                 | OS toast on completion / failure                |

Per-server overrides live in `server_overrides` (retention_days,
priority_override). UI surfaces them on the Servers page.

---

## 7. Wails bindings (frontend ↔ backend)

All methods live on `App` (`app.go`) and delegate to
`internal/app.Bindings`. JSON-serialisable args/returns only.

```go
// Onboarding
GetSetupStatus() SetupStatus           // {registered, monitoolUrl, machineName}
Register(req RegisterRequest) error
ResetRegistration() error

// Settings
GetSettings() Settings
UpdateSettings(s Settings) error
PickFolder() (string, error)           // OS folder picker via runtime

// Per-server overrides
GetServerOverrides() []ServerOverride
SetServerOverride(o ServerOverride) error
ClearServerOverride(serverId int) error

// Dashboard / data
GetDashboardSummary() DashboardSummary
GetServers(forceRefresh bool) []ServerRow
GetQueue() []QueueItem
GetHistory(filter HistoryFilter) []HistoryItem
GetConnectionStatus() ConnectionStatus

// Manual actions
RetryDownload(backupId string) error
CancelDownload(backupId string) error
ForcePoll() error
RefreshServers() error

// Service lifecycle (started automatically on app boot if registered)
StartServices() error
StopServices() error
```

Runtime events emitted to frontend:

| Event                  | Payload                              | Purpose                          |
| ---------------------- | ------------------------------------ | -------------------------------- |
| `connection:status`    | `{mode, lastSeen, sseConnected}`     | Header status pill               |
| `queue:updated`        | `[]QueueItem` summary                | Live queue table                 |
| `download:progress`    | `{backupId, bytesDone, total, mbps}` | Per-row progress bar             |
| `download:completed`   | `{backupId, outcome}`                | Toast + history refresh          |
| `servers:refreshed`    | `[]ServerRow`                        | Servers table refresh            |
| `log:line`             | `{ts, level, message}`               | Optional live-log drawer         |
| `notice`               | `{level, title, body}`               | Generic toast                    |

---

## 8. Download manager design (parallel)

* Worker pool of `parallel_downloads` goroutines.
* Job source: `queue` table rows in `queued|failed` ordered by:
  `priority ASC` (`high` < `normal` < `low`), then `file_size ASC`,
  then `enqueued_at ASC`.
* Per-job lifecycle:
  1. UPDATE state→`downloading`, started_at.
  2. Issue `GET /api/backups/download/{id}` with
     `Range: bytes=<existing_size>-`.
  3. Stream into `<file>.zip.part`, updating `bytes_done` every 1 MB
     and emitting `download:progress`.
  4. On error: sleep 5s+jitter, retry up to `max_attempts` (5).
  5. After full bytes: compute SHA-256; on mismatch → state=`failed`,
     delete `.part`, emit toast.
  6. On match: rename `.part` → final, state=`confirming`, POST
     `/api/backups/confirm`, retry every 30s until 2xx or fatal 4xx.
  7. On success: insert into `history`, delete `queue` row, emit
     `download:completed`.
* Cancellation via `context.Context` cancelled by `CancelDownload`.
* Disk-full guard: before starting, ensure free space ≥ `file_size +
  min_free_disk_gb`. Skip + emit warning if not.

---

## 9. Retention service

* Runs every hour.
* For each row in `history` with `retention_expires_at <= now() AND
  purged_at IS NULL AND file_path IS NOT NULL`:
  - Delete file from disk.
  - SET `purged_at = now()`, `file_path = NULL`.
* `retention_expires_at` is computed at insert time:
  `downloaded_at + (server_overrides.retention_days
                    ?? app_settings.default_retention_days) * 86400`.
* Changing `default_retention_days` triggers a one-off recompute of
  rows whose server has no override.
* Changing a server override recomputes all rows for that server.

---

## 10. Connection model & state machine

```
STARTUP → (no creds) → ONBOARDING
       ↘ (creds present) → CONNECTING_SSE
                            │
                            ├─ connected → DUAL_ONLINE (steady state)
                            │
                            └─ failed 3× → POLLING_ONLY
                                            (retry SSE every 60 s)

Poll error 3× consecutive → OFFLINE (back-off to 5 min)
```

Status shown in UI header. SSE is governed by `sse_enabled` setting —
if disabled, app stays in `POLLING_ONLY`.

---

## 11. Backwards compatibility

The connector uses **only** the new endpoint set. The
`/api/collector/heartbeat` endpoint is **not** called — any
authenticated request bumps `last_heartbeat_at` per server contract.

---

## 12. Build / run

```powershell
# Install Wails CLI once
go install github.com/wailsapp/wails/v2/cmd/wails@latest

# Dev (hot-reload)
wails dev

# Production build → build/bin/collector.exe
wails build -ldflags="-s -w" -trimpath
```
