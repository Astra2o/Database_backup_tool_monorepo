# Connectors — Overview

> **Scope**: design docs for the desktop **Connector** app (the office-PC
> client that pulls backup zips off Monitool). This folder is the
> design + roadmap counterpart to [`../collector-api.md`](../collector-api.md),
> which documents the wire-level HTTP/SSE contract.

---

## Terminology

The codebase, database tables, and existing HTTP API all use the word
**collector** (`collectors` table, `/api/collector/*` routes,
`collector_id`, `assigned_collector_id`, …). New design work in this
folder uses the word **connector** when talking about the *desktop app*
and its behaviour, because that's how the team refers to it day-to-day.

> **Connector ≡ Collector.** Same database row, same JWT, same API.
> When a doc here changes the wire protocol, it lands in
> [`../collector-api.md`](../collector-api.md) under the existing
> `/api/collector/*` namespace.

---

## What's in this folder

| Doc | Audience | What it covers |
| --- | --- | --- |
| [`architecture.md`](./architecture.md) | Architects, reviewers | The **why**: SSE-first / polling-fallback connection model, ≥2-of-N retention rule, reconnect catch-up, IST office-hours assumptions, GUI server table cache, download queue prioritization. |
| [`phase-1.md`](./phase-1.md) | Server-side implementer | The **what to build on the server**: schema migrations, new API endpoints (with SQL), dispatcher rewrite, settings keys, connector app state machine, failure-mode matrix, test checklist, design Q&A. |
| [`api-spec.md`](./api-spec.md) | **Connector app developer** | The **wire contract**: every endpoint with request/response examples, error codes, retry semantics, implementation hints, and a connector implementation checklist. **Hand this to whoever builds the desktop app.** |
| [`monitor-and-collector.md`](./monitor-and-collector.md) | Both sides | The **interaction model**: sequence diagrams (happy path, late connector, mid-download network drop, lost confirm, only-1-connector alert), concurrency rules, auth summary, capacity planning. |

Future phases (P2: tray UI redesign, P3: end-to-end encryption,
P4: peer-to-peer connector mesh) will land as additional files here.

---

## Why a dedicated design doc

The current single-collector flow (`available → assigned → downloaded`,
delete temp on first confirm) was fine when there was one always-on
collector machine. The real deployment looks nothing like that:

- **Connectors are office PCs in India.** Most boot between 10:00 and
  11:00 IST and shut down between 18:00 and 19:00 IST. Overnight,
  weekends, and public holidays there is **zero connector availability**.
- **Backups run 12:00 IST onwards** with a 4-hour stagger window — so
  the second half of the queue lands while connectors are still online,
  but late or retried backups can easily slip past 18:00.
- **One copy is not enough.** A backup that is downloaded by exactly one
  PC and then deleted from the server has a single point of failure.
  We want **at least two independent connector copies** before Monitool
  drops its temp copy.
- **Always-on SSE is a fantasy.** Many office networks intercept,
  buffer, or 60-second-timeout long-lived HTTP responses. The connector
  must work even when SSE is dead — a polling fallback is mandatory.

The architecture & Phase 1 docs make these constraints explicit and
design around them.

---

## Quick map

```
office PC (10:00–18:00 IST)         Monitool (24/7)
─────────────────────────           ──────────────────
connector.exe                       backups table
  │                                   │
  ├─ SSE (long-lived) ────────────►  /api/collector/events
  │     fast lane: BACKUP_READY       (push notifications)
  │     event arrives instantly
  │
  ├─ poll every 2 min ────────────►  /api/collector/poll
  │     ~100 bytes — counters +       returns hasChanges flag,
  │     pendingHash + heartbeat       pendingHash, summary
  │       │
  │       │ if hasChanges
  │       ▼
  ├─ on demand ───────────────────►  /api/collector/pending-backups
  │     full backup list              backups[] with sha256, size, …
  │
  ├─ once per day ────────────────►  /api/collector/servers
  │     servers[] for GUI table       cached 24 h on connector
  │
  └─ download + confirm ──────────►  /api/backups/download/{id}
                                     /api/backups/confirm
                                       │
                                       ▼
                         backup_connector_downloads
                              (per-connector ledger)
                                       │
                                       ▼
                         count >= backup_min_collector_downloads_to_delete
                                       │
                                       ▼
                            delete temp file, mark
                            status = 'fully_distributed'
```

See [`architecture.md`](./architecture.md) for the full picture and
[`phase-1.md`](./phase-1.md) for the implementation plan.
