# Connector Architecture

> Connector-side architecture for the desktop app that pulls backup zips
> off Monitool. Companion to [`phase-1.md`](./phase-1.md) (concrete plan)
> and [`monitor-and-collector.md`](./monitor-and-collector.md)
> (cross-component sequence diagrams).

---

## 1. Deployment reality

The connectors are **office PCs in India**, not always-on servers. The
architecture is built around these constraints:

| Constraint | Implication |
| --- | --- |
| PCs boot 10:00–11:00 IST, shut down 18:00–19:00 IST | ~7-hour daily availability window per connector |
| Backups run from 12:00 IST with a 4-hour stagger | Some backups land while connectors are still online, some don't |
| Weekends, holidays, sick days | Whole-day connector outages are normal, not exceptional |
| Office networks (proxies, NAT, AV) | Long-lived TCP/SSE connections silently die |
| Multiple offices, multiple connectors | We can require ≥2 independent copies before deleting from server |

Design conclusion: **assume connectors are usually offline; treat every
online minute as opportunistic catch-up time.**

---

## 2. Connection model — SSE-first, polling-fallback

Every connector runs **two** independent communication channels with
Monitool. Either one alone works; both together is the happy path.

### Channel A — SSE event stream (preferred, low latency)

```
Connector ──GET /api/collector/events (long-lived) ──► Monitool
         ◄──── event: connected ────
         ◄──── event: BACKUP_READY (push) ────
         ◄──── : keepalive (every 30 s) ────
```

- Pushes `BACKUP_READY` instantly when a backup becomes available.
- Server-side keepalive every 30 s.
- Connection counts as "online" for dispatcher purposes.

### Channel B — Two-step polling (mandatory fallback, eventually consistent)

The polling channel is split into a **cheap summary** + an **on-demand
full list** so the every-2-min hit stays small even when there are 50
backups in the queue.

```
Step 1 (every 2 min):
Connector ──GET /api/collector/poll ──► Monitool
         ◄──── { summary: {pendingDownload: 5, ...},
                  pendingHash: "a1b2c3d4",
                  hasChanges: true|false } ────

Step 2 (only if step 1 says hasChanges):
Connector ──GET /api/collector/pending-backups ──► Monitool
         ◄──── { backups: [ {backupId, fileSize, sha256, ...}, ... ] } ────
```

- `/poll` is the cheap heartbeat-cum-summary (~100 bytes per response).
- `/pending-backups` is the heavy list (KB scale) — fetched only when
  `pendingHash` changes or `hasChanges` is true.
- Both are idempotent — safe to call any time.
- Either call bumps `collectors.last_heartbeat_at` (no separate
  heartbeat endpoint required).

A third polling endpoint, `/api/collector/servers`, is hit **once per
day** to refresh the connector's GUI server table — see §10 below.

### Why both?

SSE is fast but unreliable on office networks: corporate proxies buffer
or 60-second-timeout long-lived responses, NAT routers evict idle
entries, antivirus terminates HTTPS streams, lid-close puts the TCP
socket into zombie state. **The connection appears alive while events
are silently dropped.**

Polling is slow but **deterministic**: every 2 min the connector gets a
full snapshot of "what you still owe me". Anything SSE missed is
recovered automatically. Polling is the source of truth; SSE is a
latency optimization.

> See `connectors/README.md` and the design Q&A in `phase-1.md` for the
> detailed reasoning.

---

## 3. Producer-consumer architecture inside the connector

The connector app has **three** concurrent loops, isolated from each
other. They communicate only through a persisted local queue.

```
┌──────────────────────────────────────────────────────────────────┐
│  Loop 1 — DISCOVERY (producer)                                    │
│  • SSE listener (BACKUP_READY events)                             │
│  • Polling timer (every 2 min → pending-backups API)              │
│  • Both write to the queue (dedupe by backupId)                   │
└────────────────┬─────────────────────────────────────────────────┘
                 │  enqueue
                 ▼
        ┌─────────────────────────────────┐
        │  Local queue (SQLite / file)     │
        │  rows: backupId, state, attempts │
        │  states: queued → downloading    │
        │          → verifying → confirmed │
        └────────┬────────────────────────┘
                 │  dequeue (oldest first)
                 ▼
┌────────────────▼─────────────────────────────────────────────────┐
│  Loop 2 — DOWNLOAD (consumer, sequential)                         │
│  • GET /api/backups/download/{id} with Range header               │
│  • Stream to disk in 1 MB read buffers                            │
│  • SHA-256 verify after full read                                 │
│  • POST /api/backups/confirm                                      │
│  • Mark queue row "confirmed" → remove                            │
└──────────────────────────────────────────────────────────────────┘

┌──────────────────────────────────────────────────────────────────┐
│  Loop 3 — RECONCILE (safety net, every 5 min)                     │
│  • Scan queue for stuck rows ("downloading" > 30 min idle)        │
│  • Scan filesystem for orphan files (file present but no row)     │
│  • Re-queue or clean up as needed                                 │
└──────────────────────────────────────────────────────────────────┘
```

### Properties

- **Discovery never blocks on download.** Polling continues while a
  large file is mid-flight; new backups join the queue without waiting.
- **Download is sequential by default.** One file at a time keeps disk
  + uplink predictable on shared office bandwidth. Concurrency knob
  added later if needed.
- **Queue is durable.** A SQLite file (or JSON-on-disk) survives app
  crashes and PC reboots. Reconcile loop catches anything left in
  flight.

---

## 4. Per-connector ledger on the server

Currently `backups` has a single `assigned_collector_id` and one
download path. Phase 1 introduces a per-connector ledger:

```
backup_connector_downloads
─────────────────────────
backup_id      FK → backups.id
collector_id   FK → collectors.id
state          enum('notified','downloading','downloaded','failed')
notified_at    datetime
download_started_at  datetime null
downloaded_at  datetime null
bytes_downloaded     bigint   null
sha256_verified      tinyint  null
error_message  text null
attempts       int default 0
UNIQUE (backup_id, collector_id)
```

The server-side state machine **per row** (one connector, one backup):

```
notified ──┬──► downloading ──┬──► downloaded   (success)
           │                  │
           │                  └──► failed ──► (back to notified on retry)
           │
           └──► (still notified — connector never started)
```

`pending-backups` polling endpoint returns rows where the state is
`notified` or `failed` for the requesting connector. As soon as the
connector hits `/download/{id}`, the state flips to `downloading` and
the row drops out of the polling list — preventing duplicate-download
storms when polling and SSE both fire.

---

## 5. ≥2-of-N retention rule

The fundamental change from the old single-collector model:

> **Monitool keeps the temp file until at least N distinct connectors
> have confirmed download. Default N = 2.**

```
backup created  ──► download_count = 0
                    status = 'available'

connector A confirms ──► download_count = 1
                          status = 'distributing' (1 of 2)
                          temp file kept

connector B confirms ──► download_count = 2
                          status = 'fully_distributed'
                          temp file deleted
                          temp_deleted_at = NOW()
```

If only one connector ever comes online (e.g., only Office A is open
that day), the backup sits in `distributing` state until a second
connector reconnects — even if that's tomorrow morning. The dispatcher
keeps offering it on every poll until the count reaches N.

`required_download_count` lives **per backup row** (default copied from
the global setting at creation time) so per-server overrides become
possible without a schema rev.

---

## 6. Reconnect catch-up flow

When a connector wakes up at 10:00 IST after being off all night:

```
1. App boots, reads stored JWT.
2. Refresh local servers cache (channel C, see §10) if expired.
3. Open SSE connection (channel A).
   ── Server has no buffered events for missed period.
4. Hit /poll first (channel B step 1).
   ── Server returns { pendingDownload: 30, hasChanges: true, ... }.
5. Hit /pending-backups (channel B step 2).
   ── API returns ALL backups still in 'notified' or 'failed' state
      for this connector, regardless of age (subject to retention TTL).
6. Discovery loop enqueues all 30, dedupe by backupId.
7. Download loop starts pulling sequentially (sorted by priority then
   size or created_at — see §10).
8. SSE keepalive + 2-min polling continue normally as files download.
```

The catch-up is **stateless on the server** — connector simply asks
"what do I owe you?" and gets the truth. No need for the server to
buffer per-connector event history.

---

## 7. Connector availability vs dispatcher

Dispatcher's "is this connector eligible?" check:

```sql
collectors.is_active = 1
AND collectors.last_heartbeat_at > NOW() - 180 SECOND
```

`last_heartbeat_at` is bumped automatically by **any** authenticated
request from that connector — SSE connect, pending-backups poll, a
download GET, a confirm POST. No dedicated `/heartbeat` endpoint
required.

Threshold = 180 s gives polling-only connectors (2 min cadence) a
30-second grace window. SSE connectors bump it on the 30-s keepalive
ack so they're well within range.

A connector that registered but neither connects SSE nor polls is
correctly considered offline and skipped by the dispatcher.

---

## 8. Failure-mode matrix

| Failure | Detection | Recovery |
| --- | --- | --- |
| SSE silently dropped (proxy timeout) | Next poll arrives normally | Polling delivers the missed events |
| Polling request blocked by firewall | `last_heartbeat_at` goes stale → connector marked offline → dispatcher skips it | Operator/user investigates network |
| Connection drops mid-download | Application read returns error | Retry GET with `Range: bytes=<currentSize>-`, 5-second backoff with jitter |
| `/confirm` lost (network blink after success) | Server still shows `downloading` state | File present locally, hash verified — connector retries `/confirm`; server upserts via `UNIQUE (backup_id, collector_id)` |
| SHA-256 mismatch | After full read | Delete local file, mark `state='failed'` on server, server schedules a fresh attempt |
| Connector PC powers off mid-download | TCP RST | Next boot: reconcile loop sees orphan file or `downloading` queue row, resumes via Range |
| Only 1 connector ever connects today | `download_count = 1 < N` after retention TTL | Email alert + escalate to admin (Phase 1 default: 72-hour grace) |
| Server restart | In-memory SSE map cleared | Connector SSE auto-reconnects after 5 s; polling already covers the gap |
| Two connectors hit `/download/{id}` simultaneously | Both succeed (idempotent reads) | Both will `/confirm` and both increment `download_count` — that's exactly the ≥N rule working |

---

## 9. Connector GUI — server table

The connector app shows a table of all servers being backed up, the
status of each server's latest backup, and whether **this** connector
already holds a copy. It's the primary operator-facing view.

### Data source

`GET /api/collector/servers` returns one row per active server with:

- Server identity (`serverName`, `projectLabel`, engine list).
- Last backup info (`createdAt`, `fileSize`, `status`, `sha256`).
- This connector's claim on the last backup (`downloadedThisBackup`,
  `downloadedAt`).
- Lifetime totals for this connector (`totalDownloadsAllTime`,
  `totalSizeBytesAllTime`).
- 30-day stats per server (`backupsLast30Days`, `successRateLast30Days`,
  `avgSizeBytes`).

### Cache policy

- TTL = 24 hours by default (server returns `cacheTtlSeconds` in the
  response, configurable via settings).
- Refresh on TTL expiry, on app boot, and on user "Refresh" click.
- Force-refresh whenever the connector sees a `serverId` in
  `/pending-backups` that isn't in the cache (new server was added
  mid-day).

### Suggested table layout

| Column | Source |
| --- | --- |
| Server | `serverName` (sub: `projectLabel`) |
| Engines | `engineSummary` |
| Last backup | `lastBackup.createdAt` (relative — "2 h ago") |
| Size | `lastBackup.fileSize` (humanized) |
| My copy | ✓ if `thisConnector.downloadedThisBackup`, else "Pending" / "Downloading X%" / "Stale" |
| 30-day | `stats.successRateLast30Days` as % |
| Total stored | `thisConnector.totalDownloadsAllTime` × `totalSizeBytesAllTime` |

### Why daily, not real-time

The server list rarely changes — one or two adds per quarter is
typical. Re-fetching every 2 min would waste bandwidth on data that's
identical 99 % of the time. The daily refresh (or on-demand) gives the
operator current-enough information without churning the server.

> The full wire shape for this endpoint lives in
> [`api-spec.md` §4](./api-spec.md).

---

## 10. Download queue prioritization

The connector's download loop dequeues rows in a deterministic order:

```
ORDER BY
    priority_rank(priority)     -- 'high' < 'normal' < 'low'
  , file_size ASC               -- small files first (fast feedback)
  , enqueued_at ASC             -- FIFO tiebreaker
```

Rationale:

- **Priority first** — admins can mark critical servers `high` so
  their backups never wait behind a 5 GB analytics dump.
- **Size second** — small files complete fast, freeing the queue and
  giving the operator visible progress. A 10 MB backup that finishes
  in 8 s is psychologically better than a 5 GB one that takes 50 min.
- **Age tiebreaker** — among same-priority same-size items, oldest
  wins. This gracefully drains backlogs from previous days.

The ordering is in-memory; no need to persist it. On app restart, the
queue table is re-read and re-sorted.

A future Phase 2 setting could expose `queueOrder = oldest-first |
smallest-first | priority-only` in the connector's UI for power users.

---

## 11. Out of scope for the architecture doc

These belong to the implementation plan in [`phase-1.md`](./phase-1.md):

- Exact column types and migration scripts.
- New / changed HTTP route SQL & side effects.
- Dispatcher rewrite specifics.
- Settings keys & defaults.
- Connector app state machine code skeleton.
- Test checklist.

These belong to the developer-facing wire contract in
[`api-spec.md`](./api-spec.md):

- Full request / response examples for every endpoint.
- Error code tables.
- Connector implementation checklist (UI, storage, loops).

These belong to the cross-component diagrams in
[`monitor-and-collector.md`](./monitor-and-collector.md):

- Sequence diagrams (happy path, late connector, network drop,
  ≥2-of-N distribution).
- API surface summary.
- Authentication summary.
