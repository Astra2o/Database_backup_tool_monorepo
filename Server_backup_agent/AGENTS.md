# AGENTS.md — Project Conventions for ekbak (ek backup agent)

This file is the source of truth for project-level workflows. Any AI agent
(Cursor, Codex, Copilot, etc.) and any human contributor working in this
repo MUST follow these rules.

---

## 1. Repository layout

```
Server_backup_agent/
├── cmd/agent/             # main package — single binary entrypoint
├── internal/              # package code (not importable outside the module)
│   ├── agent/             # agent lifecycle, registration, run loop
│   ├── api/               # HTTP client + request/response types
│   ├── backup/            # dump/zip/upload pipeline + tool resolver
│   ├── config/            # config.json schema + on-disk persistence
│   ├── enginecache/       # engines snapshot cache (replaces in-place)
│   ├── errors/            # AgentError + structured error codes
│   ├── jobctl/            # single-slot job lock
│   ├── logger/            # structured leveled logger
│   ├── server/            # inbound HTTPS API (handleHealth, handleEnginesUpdate)
│   ├── tlscert/           # self-signed cert generation + fingerprint
│   └── uploader/          # chunked backup upload to Monitool
├── docs/                  # design docs (architecture.md, agent-api.md, engine-config-flow.md)
├── scripts/               # release-time / install-time shell helpers
│   └── install-linux.sh   # one-liner Linux installer (see §8)
├── dist/                  # build artifacts — see §2 (gitignored)
│   └── release/           # `make package-linux` / `.\build.ps1 -Targets package-linux` output
├── bin/                   # legacy dev path; only used by `make dev-bin`
├── Makefile               # POSIX build commands
├── build.ps1              # Windows PowerShell build helper (works without make)
├── go.mod                 # module declaration
└── AGENTS.md              # this file
```

---

## 2. Build outputs MUST live under `dist/<os>-<arch>/`

Every release-grade binary is written to its own per-platform folder so a
sysadmin can `scp dist/linux-amd64/ root@host:/opt/backup-agent/` and run
the binary in place — no rename, no PATH editing, no double-check on
which architecture they grabbed.

| Target | Folder | Binary name |
| --- | --- | --- |
| Windows amd64 | `dist/windows-amd64/` | `ekbak.exe` |
| Linux amd64 | `dist/linux-amd64/` | `ekbak` |
| Linux arm64 | `dist/linux-arm64/` | `ekbak` |
| macOS amd64 | `dist/darwin-amd64/` | `ekbak` |
| macOS arm64 | `dist/darwin-arm64/` | `ekbak` |

> **Note on the Go module name:** the module in `go.mod` is still
> `server-backup-agent` and all `internal/` imports use that path.
> That is purely an internal identifier — the user-facing binary,
> command, systemd service, and Linux system user are all `ekbak`.
> The Go module is deliberately not renamed because it would force
> mechanical churn across every Go file without any user benefit.

> **Rule for AI agents:** when asked to "build" or "rebuild" without further
> qualification, pick the user's host platform and write to
> `dist/<os>-<arch>/`. Never drop a fresh binary directly into `bin/`,
> `./`, or `cmd/agent/` — those locations are reserved for legacy
> tooling and will produce stale-binary bugs of the kind tracked in
> `docs/engine-config-flow.md`.
>
> **Additional rule for AI agents:** at the end of any change that
> modifies Go source under `cmd/` or `internal/` — or the
> `scripts/install-linux.sh` installer — you MUST also refresh
> `dist/release/` via `make package-linux` (or
> `.\build.ps1 -Targets package-linux`). The release bundle is the
> exact artifact Monitool serves to end-users via the one-liner
> installer; a stale `dist/release/` ships old binaries to fresh
> hosts and breaks SHA-256 verification on the operator side. See
> §3.4.1 for the full justification + workflow.

`bin/` is kept ONLY for the `make dev-bin` shortcut (writes
`bin/ekbak.exe` for backwards-compatible muscle memory).
Agents should NOT write any other artifact there.

---

## 3. How to build

Pick the recipe that matches the contributor's environment.

### 3.1 PowerShell on Windows (preferred — matches the host running the agent)

```powershell
# default: build for the current Windows host → dist/windows-amd64/ekbak.exe
.\build.ps1

# wipe dist/ first, then rebuild every supported platform
.\build.ps1 -Clean -Targets all

# build only Linux + Windows artifacts
.\build.ps1 -Targets windows,linux

# build for current host AND launch immediately (handy local debug)
.\build.ps1 -Run
```

### 3.2 Make on Linux / macOS / WSL / Git Bash

```bash
make build              # current host  → dist/host/ekbak[.exe]
make build-windows      # → dist/windows-amd64/ekbak.exe
make build-linux        # → dist/linux-amd64/ekbak
make build-linux-arm64  # → dist/linux-arm64/ekbak
make build-darwin       # → dist/darwin-amd64/ekbak
make build-darwin-arm64 # → dist/darwin-arm64/ekbak
make build-all          # every platform above

make clean              # wipe dist/ and bin/
make help               # full target list
```

### 3.4 Packaging a Linux release

The `package-linux` target bundles the binaries, the
`scripts/install-linux.sh` one-liner installer, and their SHA-256
checksums into `dist/release/` — ready for the Monitool backend team
to host. The on-server install flow is:

```bash
curl -fsSL https://monitool.example.com/downloads/server-agents/install-linux.sh | sudo bash
```

Build and inspect locally:

```bash
make package-linux          # Linux/macOS/WSL/Git Bash
.\build.ps1 -Targets package-linux   # native Windows PowerShell
```

Resulting layout (Monitool must serve these at the URLs shown):

```
dist/release/
├── install-linux.sh                          → /downloads/server-agents/install-linux.sh
├── linux-amd64/
│   ├── ekbak                                 → /downloads/server-agents/linux-amd64/ekbak
│   └── ekbak.sha256                          → /downloads/server-agents/linux-amd64/ekbak.sha256
└── linux-arm64/
    ├── ekbak                                 → /downloads/server-agents/linux-arm64/ekbak
    └── ekbak.sha256                          → /downloads/server-agents/linux-arm64/ekbak.sha256
```

See §8 below for full installer behavior + override knobs.

#### 3.4.1 MANDATORY — refresh `dist/release/` after every code change

**Rule for AI agents and human contributors alike:** any change that
touches a Go file under `cmd/` or `internal/`, or the
`scripts/install-linux.sh` installer, MUST be followed by a
`package-linux` rebuild before the change is considered done.

Why: `dist/release/` is the exact bundle the Monitool backend serves
to end-users via the one-liner installer. If the bundle is stale,
servers running the install command will fetch an older binary
**and the SHA-256 checks will silently disagree** with whatever
fresh hash `install-linux.sh` computes locally — leading to either
failed installs or, worse, an accepted-but-stale binary running in
production while the source tree shows the fix is "merged".

The refresh is one command:

```bash
make package-linux                       # POSIX / WSL / Git Bash
.\build.ps1 -Targets package-linux       # Windows PowerShell
```

This produces fresh `dist/release/linux-amd64/ekbak`,
`dist/release/linux-arm64/ekbak`, their `.sha256` siblings, and a
fresh copy of `install-linux.sh`. Verify with `git status dist/`
that the tree changed; if it didn't, the rebuild was a no-op
(unchanged sources → unchanged outputs). If you suspect Go's build
cache is hiding a real change, pass `-Clean` to force a clean
rebuild before re-running `package-linux`.

If the change ALSO touched the host-developer workflow (interactive
CLI flows, anything you'll re-test on Windows immediately), refresh
`dist/windows-amd64/ekbak.exe` too:

```powershell
.\build.ps1 -Targets windows
```

Otherwise the §5 "stale-binary checklist" — running an old
`ekbak.exe` next to a freshly-fixed source tree — will bite you.

### 3.3 Direct `go build` (rare — only when the helpers above are unavailable)

```bash
GOOS=linux GOARCH=amd64 go build -o dist/linux-amd64/ekbak ./cmd/agent
```

Always preserve the `dist/<os>-<arch>/ekbak[.exe]` shape.

---

## 4. How to run

### 4.1 On Windows (the host this repo is being developed on)

```powershell
cd dist\windows-amd64
.\ekbak.exe register   # first time only
.\ekbak.exe run        # foreground
.\ekbak.exe run -bg    # detached background process
.\ekbak.exe status
.\ekbak.exe logs
.\ekbak.exe stop
```

### 4.2 On Linux / macOS

```bash
cd dist/linux-amd64
./ekbak register
./ekbak run
```

> In production (Linux server), the standard install puts `ekbak` on
> `$PATH` via the one-liner installer (see §8) — you do not need to
> `cd` anywhere; just run `ekbak <command>` from anywhere.

### 4.3 Running from Git Bash / MINGW64 on Windows

Git Bash does NOT auto-resolve `.exe`. Always use the explicit name:

```bash
cd dist/windows-amd64
./ekbak.exe run
```

Do NOT run a binary called `ekbak` (no extension) on Windows
— that filename was historically used as a stale leftover and can
silently mask new fixes.

---

## 5. Stale-binary checklist

Before debugging "my fix isn't taking effect", confirm:

1. The running binary timestamp is newer than the most recent code change
   (`Get-Item dist\windows-amd64\ekbak.exe | Select LastWriteTime`).
2. There is no leftover `bin/ekbak` (no extension) that an
   old `cd bin && ./ekbak` muscle-memory invocation might
   pick up.
3. `Get-Process ekbak` shows the PID matches the binary
   you intended to run.
4. The agent log banner reports the new PID immediately after restart.

Whenever a contributor reports "the same error keeps happening after my
fix," start by running `.\build.ps1 -Clean` and re-running from
`dist/windows-amd64/`.

---

## 6. Tests, lint, vet

```bash
make vet            # go vet ./...
make test           # full test suite
go test ./internal/backup/ -run TestResolveTool -v   # focused
```

CI gates: vet must pass cleanly and the resolver tests must stay green.
Add new tests next to the package they cover (e.g.
`internal/backup/<feature>_test.go`).

---

## 7. Where to put new docs

| Topic | File |
| --- | --- |
| Top-level architecture | `docs/architecture.md` |
| Inbound / outbound HTTP contract | `docs/agent-api.md` |
| Engine config update flow + tool resolver | `docs/engine-config-flow.md` |
| Build / run conventions | `AGENTS.md` (this file) |
| Project README | `README.md` |

When designing a new flow that crosses the agent ↔ Monitool boundary,
add a sibling doc in `docs/` and link it from `architecture.md` under
the matching phase.

---

## 8. Production install on Linux (one-liner)

The script `scripts/install-linux.sh` is what end-users run on their
own servers to install the agent. It is published by the Monitool
backend at `${MONITOOL_URL}/downloads/server-agents/install-linux.sh` and is consumed via:

```bash
curl -fsSL https://dbbackup.example.com/downloads/server-agents/install-linux.sh | sudo MONITOOL_URL=https://dbbackup.example.com bash
```

What it does (in order):

1. Detects the CPU architecture (`x86_64`/`amd64` → `amd64`, `aarch64`/`arm64` → `arm64`).
2. Downloads the binary from `${MONITOOL_URL}/downloads/server-agents/linux-<arch>/ekbak`.
3. Verifies SHA-256 against the matching `.sha256` file (warns and proceeds if absent).
4. Installs to `/usr/local/bin/ekbak` (mode `0755`) — `ekbak` becomes a global command.
5. Creates the `ekbak` system user and `/var/lib/ekbak/` (mode `0750`).
   Backups, tokens, and TLS material live under
   `/var/lib/ekbak/ek-backup-agent/`.
6. Writes `/etc/systemd/system/ekbak.service` with:
   - `User=ekbak`, `Group=ekbak`
   - `WorkingDirectory=/var/lib/ekbak` ← **why config paths can stay relative**
   - `Restart=on-failure`, hardening flags (`ProtectSystem=strict`, `PrivateTmp=true`, ...)
7. `systemctl daemon-reload && systemctl enable ekbak` (boot-on-start).
8. **Does not start the service** — registration has to come first.
9. Prints next-step `register` instructions.

### Override the Monitool source URL

For self-hosted Monitool installations, override the baked-in default:

```bash
curl -fsSL https://m.acme.com/downloads/server-agents/install-linux.sh | sudo MONITOOL_URL=https://m.acme.com bash
# or
curl -fsSL https://m.acme.com/downloads/server-agents/install-linux.sh | sudo bash -s -- --monitool-url https://m.acme.com
```

### Upgrade path

Re-running the installer on an existing host is the upgrade flow.
The service is stopped, the binary is replaced, and the service is
restarted **only if** it was previously registered AND was running
before the upgrade. If the host was never registered, the user must
still run `register` manually.

### Why relative paths in config.json keep working

`config.Load()` resolves any relative path field in `config.json`
(such as `ek-backup-agent/agent.log`) against the directory of the
config file itself. Combined with the systemd
`WorkingDirectory=/var/lib/ekbak`, this means the same default
`config.json` works whether the binary is invoked from a service,
from `/tmp`, or directly out of `dist/<os>-<arch>/`. See
`internal/config/config.go::Load` and `Save` (the symmetric Save
relativizes paths back to keep on-disk configs portable).
