# ekbak — ek backup agent

A production-grade database backup agent written in Go. Runs on database
servers to automate MySQL, PostgreSQL, and MongoDB backups, then uploads
them to the [Monitool](../Deploy-Monitor-Tool) dashboard via chunked REST
API. Single command: `ekbak`.

**Phase A architecture — push model, no polling.** The agent runs its
own HTTPS server (self-signed cert pinned by Monitool at registration
time) and waits for Monitool to push a `POST /api/v1/health` trigger
when a backup is due. Progress is reported back over Monitool's
`/api/agent/progress` endpoint at every phase boundary.

## Features

- **Push-based triggers** — no periodic polling; agent listens on HTTPS
  for Monitool to call `/api/v1/health { takeBackup: true }`
- **Self-signed TLS with TOFU pinning** — agent generates its own cert,
  Monitool pins the SHA-256 fingerprint at registration
- **Multi-engine support** — MySQL (`mysqldump`), PostgreSQL
  (`pg_dump`), MongoDB (`mongodump`)
- **Local engines cache** — engines snapshot is seeded from
  `GET /api/agent/engines` and refreshed via Monitool's
  `POST /api/v1/engines/update` push
- **Chunked uploads** — large backups are split into configurable chunks
  (default 10 MB) with exponential backoff retry
- **SHA-256 verification** — archive integrity validated end-to-end
- **Progress reporting** — `connecting → dumping → compressing →
  uploading → done` is pushed live for the dashboard
- **Interactive setup** — first-run prompts for Monitool URL and
  activation key
- **Graceful shutdown** — finishes active jobs before stopping
- **Single static binary** — zero runtime dependencies (no Python,
  Node, .NET, etc.)
- **Cross-platform** — builds for Linux, Windows, and macOS (amd64/arm64)

## Quick Start

### Production install (Linux server, one-liner)

```bash
curl -fsSL https://dbbackup.example.com/downloads/server-agents/install-linux.sh | sudo MONITOOL_URL=https://dbbackup.example.com bash
```

After install, `ekbak` is on `$PATH` and a `systemd` unit (`ekbak.service`)
is enabled on boot. Register and start:

```bash
sudo -u ekbak ekbak register \
  --url https://dbbackup.example.com \
  --key AGENT-A1B2-C3D4-E5F6

sudo systemctl start  ekbak
sudo systemctl status ekbak
sudo journalctl -u    ekbak -f
```

### Local development build

```bash
# Build for the host platform
make build                 # Linux / macOS / WSL
.\build.ps1                # native Windows PowerShell

# Register (interactive — prompts for Monitool URL + activation key)
./dist/host/ekbak register

# Or register non-interactively
./dist/host/ekbak register \
  --url https://monitool.example.com \
  --key AGENT-A1B2-C3D4-E5F6

# Start in the foreground (Ctrl+C to stop)
./dist/host/ekbak run

# Start detached / pm2-style
./dist/host/ekbak run -bg
./dist/host/ekbak status
./dist/host/ekbak logs
./dist/host/ekbak stop
```

The `register` command:

1. Calls `GET /api/agent/whoami` on Monitool to detect this host's
   public IP.
2. Generates a self-signed ECDSA P-256 TLS cert with that IP in the
   subjectAltName, writes PEM cert + key to disk.
3. Posts `endpointUrl` (`https://<public-ip>:<listen_port>`) and the
   cert SHA-256 fingerprint to `POST /api/agent/register`.
4. Persists the returned `agentToken` (JWT) and `monitoolSecret`
   (32-byte hex) to disk with mode 0600.

After registration, `run` boots the HTTPS server on `listen_port`
(default `8443`), seeds the engines cache, and notifies Monitool via
`POST /api/agent/reconnect` so any same-day failed jobs get re-armed
immediately.

## Documentation

| Document | Description |
|----------|-------------|
| [`docs/architecture.md`](docs/architecture.md) | Phased roadmap (A, B, C) |
| [`docs/agentapireqirement.md`](docs/agentapireqirement.md) | Full HTTP contract |

## Project Structure

```
Server_backup_agent/
├── cmd/agent/main.go              Entry point — CLI dispatcher
├── internal/
│   ├── agent/                     Lifecycle (register, run, restart, stop, status, logs)
│   │   ├── agent.go               Run() — HTTPS server + reconnect + graceful shutdown
│   │   ├── register.go            whoami → cert gen → /api/agent/register
│   │   ├── start.go / restart.go / stop.go / status.go / logs.go / configure.go
│   │   └── state.go / spawn*.go   PID state file + cross-platform spawn helpers
│   ├── api/client.go              Agent → Monitool HTTP client
│   ├── server/                    Agent's own HTTPS server (Monitool → agent)
│   │   ├── server.go              /api/v1/health + /api/v1/engines/update
│   │   └── auth.go                Constant-time bearer-token middleware
│   ├── tlscert/tlscert.go         Self-signed cert generation + fingerprinting
│   ├── enginecache/enginecache.go Local engines cache (atomic JSON writes)
│   ├── jobctl/jobctl.go           Single-flight job-slot guard
│   ├── backup/
│   │   ├── executor.go            dump → zip → hash → upload pipeline
│   │   ├── progress.go            Reporter interface + APIReporter
│   │   ├── mysql.go / postgres.go / mongo.go
│   │   └── archive.go             ZIP compression + SHA-256
│   ├── uploader/uploader.go       Chunked upload with retries
│   ├── config/config.go           Config + token + monitool-secret + interactive menu
│   ├── errors/errors.go           Typed error codes
│   └── logger/logger.go           Structured logger with rotation
├── bin/config.json                Default config template
├── docs/                          Architecture + API contract
├── Makefile                       Cross-platform build targets
└── go.mod
```

## External binaries the agent shells out to

The agent does NOT bundle DB client tools — they must already be
installed on the server. These are not Go packages; they are
system-level binaries that must be in `$PATH`:

| Engine | Required binary |
|---|---|
| MySQL | `mysqldump`, `mysql` |
| PostgreSQL | `pg_dump`, `psql` |
| MongoDB | `mongodump` (+ optional `mongosh` for collection counts) |

The Go binary itself has no runtime dependencies — drop the `.exe` /
ELF on the box and run it.

## License

Internal tool — not for public distribution.
