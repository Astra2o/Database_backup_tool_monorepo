# Database Backup Tool — Monorepo

Unified monorepo combining the three interconnected components of the **Monitool** database backup platform, imported via `git subtree` with full commit history preserved while keeping each original repository and its `origin` remote untouched.

## Architecture Overview

```
┌──────────────────────────┐      HTTPS (push trigger)      ┌──────────────────────────┐
│  Server_backup_agent     │ ◀───────────────────────────── │  Deploy-Monitor-Tool     │
│  (ekbak — Go CLI/Agent)  │ ─────────────────────────────▶ │  (Monitool — Next.js)    │
└──────────────────────────┘   chunked upload + progress    └────────────┬─────────────┘
                                                                         │
                                                           SSE + Range   │
                                                           downloads     ▼
                                                            ┌──────────────────────────┐
                                                            │  Db-backup-connector     │
                                                            │  (collector.exe — Wails) │
                                                            └──────────────────────────┘
```

## Repositories Included

| Directory | Upstream Repo | Imported Branch | Stack | Role |
| :--- | :--- | :--- | :--- | :--- |
| [`Server_backup_agent`](./Server_backup_agent) | `E-karigar-Technologies/Server_backup_agent` | `main` | Go (static binary `ekbak`) | Runs on DB servers (MySQL, PostgreSQL, MongoDB); listens on HTTPS with self-signed TLS + TOFU pinning, runs dumps, and uploads chunks to Monitool. |
| [`Deploy-Monitor-Tool`](./Deploy-Monitor-Tool) | `E-karigar-Technologies/Deploy-Monitor-Tool` | `connector/detail` | Next.js 16, React 19, TypeScript, Tailwind, MySQL | Central **Monitool** web dashboard & API; triggers backups on agents, receives chunked uploads, and exposes job/SSE endpoints for connectors. |
| [`Db-backup-connector`](./Db-backup-connector) | `E-karigar-Technologies/Db-backup-connector` | `feature/system-tray` | Go, Wails v2, React, TypeScript, Tailwind, SQLite | Windows desktop **Connector** (`collector.exe`); discovers backup jobs via SSE + polling, downloads backups with parallel HTTP Range resume & SHA-256 verification, and manages local retention. |

## Quick Start (Per Component)

### 1. `Server_backup_agent` (`ekbak`)
```powershell
cd Server_backup_agent
.\build.ps1
# Binary output: dist/host/ekbak.exe
```
See [`Server_backup_agent/README.md`](./Server_backup_agent/README.md) for Linux install, registration, and `ekbak` CLI usage.

### 2. `Deploy-Monitor-Tool` (Monitool)
```powershell
cd Deploy-Monitor-Tool
npm install
npm run db:migrate
npm run dev
```
Default production start script runs on port `3044` (`npm run start`).

### 3. `Db-backup-connector` (`collector.exe`)
```powershell
cd Db-backup-connector
wails dev                                  # hot-reload development
wails build -ldflags="-s -w" -trimpath     # production binary: build\bin\collector.exe
```
See [`Db-backup-connector/README.md`](./Db-backup-connector/README.md) for Wails prerequisites and headless autostart details.

---

## Syncing Updates from the Original Repos

The three original repositories in `..\Database_backup_tool\` keep their own `.git` directories and `E-karigar-Technologies` remotes completely intact.

To pull the latest changes from the three local repos into this monorepo:

```powershell
# 1. First, pull latest in the original repos (in ..\Database_backup_tool\)
# 2. Then run the sync script in this monorepo:
.\sync-subtrees.ps1
```

Or run manually:
```powershell
git subtree pull --prefix=Db-backup-connector "..\Database_backup_tool\Db-backup-connector" feature/system-tray
git subtree pull --prefix=Deploy-Monitor-Tool "..\Database_backup_tool\Deploy-Monitor-Tool" connector/detail
git subtree pull --prefix=Server_backup_agent "..\Database_backup_tool\Server_backup_agent" main
```

## Pushing This Monorepo to Your Personal GitHub

1. Create an empty repository on your GitHub account (do **not** initialize with README/license).
2. Add your GitHub repo as `origin` and push:
   ```powershell
   git remote add origin https://github.com/<your-username>/<your-monorepo>.git
   git push -u origin main
   ```
