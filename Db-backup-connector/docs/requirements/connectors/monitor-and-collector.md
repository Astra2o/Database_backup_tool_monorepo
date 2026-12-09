# Monitor Tool ↔ Connector — Cross-Component Architecture

> How Monitool (the Next.js dashboard) and the desktop Connector app
> cooperate to deliver backups reliably across flaky office networks
> with a ≥2-of-N retention rule.
>
> Read [`architecture.md`](./architecture.md) for the why and
> [`phase-1.md`](./phase-1.md) for the what to build.

---

## 1. Two-component model

```
                          ┌──────────────────────────────────────┐
                          │       Monitor Tool (Monitool)         │
                          │       Next.js + MySQL, always-on      │
                          │                                       │
                          │   ┌──────────────────────────────┐   │
                          │   │ Authoritative state           │   │
                          │   │  • backups                    │   │
                          │   │  • backup_connector_downloads │   │
                          │   │  • collectors (last_seen)     │   │
                          │   └──────────────────────────────┘   │
                          │                                       │
                          │   Loops:                              │
                          │    • dispatchBackups (30 s)           │
                          │    • cleanupFullyDistributed (5 min)  │
                          │    • alertUnderDistributed (30 min)   │
                          └──────────┬─────────────┬─────────────┘
                                     │             │
                            HTTPS REST + SSE
                                     │             │
                ┌────────────────────┴───┐     ┌───┴────────────────────┐
                │  Connector A (Office 1)│     │ Connector B (Office 2) │
                │  desktop app, 10–18 IST│     │ desktop app, 10–19 IST │
                │                        │     │                        │
                │  Loops:                │     │  Loops:                │
                │   • Discovery (SSE+poll)│    │   • Discovery (SSE+poll)│
                │   • Download (sequential│    │   • Download           │
                │   • Reconcile (5 min)  │     │   • Reconcile          │
                │                        │     │                        │
                │  Local state:          │     │  Local state:          │
                │   • queue.db           │     │   • queue.db           │
                │   • downloads/*.zip    │     │   • downloads/*.zip    │
                └────────────────────────┘     └────────────────────────┘
```

### Where state lives

| State | Owner | Why |
| --- | --- | --- |
| Backup file existence + SHA | Monitool | Single source of truth for what exists |
| Per-connector download progress | Monitool (`backup_connector_downloads`) | Drives the polling endpoint and ≥N rule |
| Connector liveness | Monitool (`collectors.last_heartbeat_at`) | Dispatcher uses it to decide who to notify |
| In-flight download bytes | Connector (`queue.db` + filesystem) | Survives Monitool restarts |
| Local file storage path | Connector | Operator's machine, not Monitool's concern |

> **Rule of thumb:** Monitool owns *delivery commitments*; the connector
> owns *the file on disk*. Neither one trusts the other to remember
> what they own.

---

## 2. API surface

Phase 1 minimum viable surface (7 endpoints + 1 deprecated):

| # | Method | Path | Caller | Purpose |
| - | --- | --- | --- | --- |
| 1 | POST | `/api/collector/register` | Connector (one-time) | Trade activation key for JWT |
| 2 | GET  | `/api/collector/events` | Connector (long-lived) | SSE push channel — fast path |
| 3 | GET  | `/api/collector/poll` | Connector (every 2 min) | Lightweight summary + heartbeat |
| 4 | GET  | `/api/collector/pending-backups` | Connector (on-demand) | Full pending list — fetched only when `/poll` says state changed |
| 5 | GET  | `/api/collector/servers` | Connector (daily + on user refresh) | Server table data for connector GUI |
| 6 | GET  | `/api/backups/download/{backupId}` | Connector | Range-supported file fetch |
| 7 | POST | `/api/backups/confirm` | Connector | Idempotent download confirmation |
| – | POST | `/api/collector/heartbeat` | Old connectors only | **Deprecated** — accepted as no-op |

The polling channel is split into **three tiers** to keep the
every-2-minute payload tiny:

```
/poll               cheap counters + change-hash    (~100 bytes)
/pending-backups    full backup list                (KB — only if /poll says changed)
/servers            full server table for GUI       (KB — once per day)
```

Full wire contract in [`api-spec.md`](./api-spec.md). This doc focuses
on **interaction patterns** between the two components.

---

## 3. Sequence diagrams

### 3.1 Happy path — backup lands while two connectors are online

```
Time   Agent             Monitool                 Connector A         Connector B
────   ─────             ────────                 ───────────         ───────────
12:00  ─upload──────────►  store + SHA
                           backups row insert
                           status='available'
                           download_count=0

12:00      dispatchBackups tick:
           ─INSERT bcd(A, notified)
           ─INSERT bcd(B, notified)
           ─SSE BACKUP_READY ──────────────────►  enqueue
           ─SSE BACKUP_READY ─────────────────────────────────────►  enqueue

12:00.1                                            GET /download/{id} (Range: 0-)
                           bcd(A) → 'downloading'
                           ─stream ────────────►  write to .part

12:00.2                                                                GET /download/{id}
                           bcd(B) → 'downloading'
                           ─stream ──────────────────────────────────► write to .part

12:03                                              SHA verify ✓
                                                   POST /confirm
                           bcd(A) → 'downloaded'
                           download_count = 1
                           status='distributing'

12:04                                                                  SHA verify ✓
                                                                       POST /confirm
                           bcd(B) → 'downloaded'
                           download_count = 2
                           status='fully_distributed'

12:09     cleanupFullyDistributed tick:
           ─delete temp file
           ─temp_deleted_at = NOW()
```

### 3.2 Late connector — Office B opens at 10:00 next morning

```
Day 1, 12:00  Agent ─upload─► Monitool
              dispatch tick:
                bcd(A, notified) + SSE → A downloads & confirms
                bcd(B, notified) + SSE? B is offline (PC off)
                  → just an INSERT, no SSE delivery
              status='distributing' (1 of 2)
              download_count=1

Day 1, 18:00  Connector A shuts down (office closed)
Day 1, …      Monitool keeps temp file. status='distributing'.

Day 2, 10:00  Connector B boots
              ─GET /servers ──────────────────► server   (if cache stale)
              ◄─ { servers: [...] }                       (refresh GUI table)
              ─SSE connect ───────────────────► server
              ─GET /poll ─────────────────────► server   (1st poll after boot)
              ◄─ { pendingDownload: 1, hasChanges: true,
                   pendingHash: "..." }
              ─GET /pending-backups ──────────► server
              ◄─ { backups: [yesterdays_backup, ...] }
              enqueue, download, confirm
              download_count=2 → fully_distributed
              cleanup cron deletes temp file
```

This works because:

- Monitool **never deleted the file** — only 1 confirmed copy existed.
- The pending-backups endpoint returns the row regardless of age (up
  to `max_age_hours`).
- The ledger row for B was already `notified` from yesterday's
  dispatcher tick. The polling endpoint sees `state='notified'` and
  returns it.

### 3.3 Network drop mid-download

```
Connector       Monitool
─────────       ────────
GET /download/{id}
  Range: bytes=0-
  ─────────────────────►   bcd → 'downloading'
                           stream 524 MB total
◄────────── 200 MB ──────  (TCP RST after office router blip)

— sleep 5 s + jitter —

GET /download/{id}
  Range: bytes=200000000-
  ─────────────────────►   (no state change; already 'downloading')
                           stream remaining 324 MB
◄────────── 324 MB ───────

SHA verify ✓
POST /confirm
  ─────────────────────►   bcd → 'downloaded'
                           recompute count
                           respond { ok, count, fullyDistributed }
```

Server holds no upload-style chunk state; it's just a Range-supported
GET. The connector owns the resume offset (the size of the `.part`
file on disk).

### 3.4 SHA mismatch / corrupted download

```
Connector                            Monitool
─────────                            ────────
GET /download/{id}                   bcd → 'downloading'
◄──── full bytes ────────────────────
SHA verify ✗  (mismatch)

(no /confirm called, file deleted locally)

— next dispatch tick (30 s later) —
                                     dispatcher sees:
                                       backup not yet 'fully_distributed'
                                       bcd(this connector) state='downloading'
                                       download_started_at > 5 min ago
                                       → reset to 'notified'
                                     SSE re-emits BACKUP_READY (or the
                                     next poll picks it up)

GET /download/{id} again with Range: bytes=0-
... retry until success or attempts >= 5
```

The dispatcher's "stale downloading" cleanup (analogous to
`getTimedOutAssignedBackups` today) makes the per-connector ledger
self-healing.

### 3.5 Confirm packet lost (network blink after success)

```
Connector                                    Monitool
─────────                                    ────────
GET /download/{id}                           bcd → 'downloading'
◄──── full bytes ────────────────────
SHA verify ✓
POST /confirm  ─────────────────────────────►  (timeout, no response)
                                              UNKNOWN: did server receive?

— file present locally, marked 'verifying' in queue.db —

— retry POST /confirm 30 s later —
POST /confirm  ─────────────────────────────► UPSERT bcd → 'downloaded'
                                              (was already 'downloaded' from
                                              first call — idempotent)
                                              recompute count
◄────  { ok: true, count: 2, fullyDistributed: true }
```

Idempotency is enforced by `UNIQUE (backup_id, collector_id)` plus
`ON DUPLICATE KEY UPDATE`. Either the first or the retry wins; both
end up identical.

### 3.6 Only 1 connector ever confirms (24-hour alert path)

```
Day 1, 12:00  Agent ─upload─► Monitool, status='available'
              dispatch fans out → bcd(A,B,C,D all notified)
Day 1, 12:05  Connector A confirms → count=1, status='distributing'
              (no other office is open today)
Day 2, 12:00  alert_on_under_distributed tick: backup is 24 h old, alert
              email fired to backup_alert_recipients

Day 4, 12:00  cleanup tick: backup is 72 h old (max_age_hours)
              download_count=1 (>0) → status='expired'
              delete temp file
              expired-with-partial-distribution email fired
```

The operator gets two emails: a **warning** at 24 h and a **failure**
at 72 h. Both are gated by per-key settings.

---

## 4. Concurrency rules

### 4.1 Two connectors fetch the same backup at once

Both `GET /download/{id}` requests succeed independently — they're
plain HTTP reads of the same file on disk. The ledger has separate
rows per connector, so there's no conflict.

Both `POST /confirm` calls go through a transaction:

```sql
START TRANSACTION;
  INSERT ... ON DUPLICATE KEY UPDATE state='downloaded' ...;  -- per-connector
  UPDATE backups SET download_count = (SELECT COUNT(*) ...);  -- recomputed
  UPDATE backups SET status = ... WHERE id = :id;             -- threshold check
COMMIT;
```

MySQL row-level locking on the `backups` row serialises the count
update. Both connectors see the correct final count. If both confirms
happen in the same second and both push count from 1→2, the second
transaction reads the just-committed `count=1` and writes `count=2`.

### 4.2 Multiple Monitool instances (multi-replica deploy)

Today only Loop 2 (`dispatchBackups`) is multi-instance safe. With
the new model:

- Dispatcher fan-out is **idempotent** — UPSERT of `notified` rows
  means duplicate ticks just bump the timestamp.
- Cleanup cron is **idempotent** — `temp_deleted_at IS NULL` guard
  ensures only one instance actually deletes.
- SSE: each instance maintains its own connector socket map. A
  connector connects to one specific instance (sticky session).
  Dispatcher running on instance 2 can't push SSE to a connector
  attached to instance 1 — but the connector's 2-min poll picks it up
  regardless. No special handling needed.

> **Why this matters:** the design degrades gracefully on multi-replica
> deploys. Polling makes the system tolerant of "wrong instance got the
> push event."

---

## 5. Authentication summary

| Caller | Callee | Auth | Notes |
| --- | --- | --- | --- |
| Connector | Monitool register | One-time activation key (bcrypt-hashed in DB) | Returns long-lived JWT |
| Connector | Monitool everything else | `Authorization: Bearer <connector_jwt>` | Token valid 365 days |
| Monitool | Connector | *no callbacks* | Server-to-client only via SSE push |

The connector JWT carries `collector_id` (UUID). Server middleware
resolves it to the `collectors` row and enforces:

- `is_active = 1` — disabled connectors get 403.
- Per-request `last_heartbeat_at = NOW()`.

The connector machine never stores backup-server credentials, never
talks to S3 directly, and never accepts inbound connections. The
attack surface is tiny.

---

## 6. Operational visibility

### 6.1 Admin dashboard signals

| Page | What an admin should see |
| --- | --- |
| `/backup/collectors` | Online status (SSE / polling / offline), connection_mode, last_heartbeat_at, today's downloads count |
| `/backup/backups` | Per-backup `download_count / required_download_count`, status, "awaiting connectors" badge for `distributing` rows |
| `/backup/backups/{id}` | Per-connector ledger table — who downloaded, who's still owed, who failed |
| `/backup/reports/{date}` | Daily roll-up: backups created, fully_distributed, distributing, expired |

### 6.2 Connector-side log lines

```
2026-06-09T10:01:33Z [Discovery] SSE connected to monitool
2026-06-09T10:01:34Z [Discovery] poll: 30 backups pending
2026-06-09T10:01:34Z [Queue] enqueued 30, dedupe=0
2026-06-09T10:01:35Z [Download] start b1c2d3e4 (500 MB)
2026-06-09T10:04:12Z [Download] complete b1c2d3e4, sha-ok, confirm-ok
2026-06-09T10:04:13Z [Download] start f5a67890 (220 MB)
2026-06-09T10:05:33Z [Download] interrupted at 130 MB, resume from offset
2026-06-09T10:06:11Z [Download] complete f5a67890
2026-06-09T10:09:34Z [Discovery] poll: 1 new backup
2026-06-09T18:02:00Z [Lifecycle] graceful shutdown — queue persisted
```

---

## 7. Capacity planning

| Quantity | Formula | Example (50 servers, 4 connectors, daily backup) |
| --- | --- | --- |
| Daily backups created | `N_servers × frequency` | 50 backups/day |
| Daily download events | `N_backups × required_count` | 100 download events/day |
| Daily confirms | same | 100 confirms |
| Pending-backups poll volume | `N_connectors × 720 polls/day` | 2,880 polls/day |
| Average ledger rows | `N_backups × N_connectors_offered` | 200 rows/day, ~6,000/month |
| Temp disk usage | `avg_size × pending_backups` | 500 MB × 30 backups = 15 GB peak |

`backup_connector_downloads` is the hottest table after `backup_jobs`.
Indexes on `(collector_id, state)` and `(backup_id, state)` keep both
the polling endpoint (`WHERE collector_id = :id AND state IN (...)`)
and the recompute (`COUNT(*) WHERE backup_id = :id AND state =
'downloaded'`) at constant time.

---

## 8. What changes for existing modules

| Module | Change |
| --- | --- |
| `src/lib/cron/dispatch-backups.ts` | Rewrite — fan-out instead of single-target failover |
| `src/lib/cron/cleanup-stale-uploads.ts` | Unchanged (upload pipeline) |
| **NEW** `src/lib/cron/cleanup-fully-distributed.ts` | Delete temp files when status flips |
| **NEW** `src/lib/cron/alert-under-distributed.ts` | Operator email at 24 h |
| `src/app/api/collector/events/route.ts` | Add `BACKUP_REVOKED` event, include `sha256` in `BACKUP_READY` |
| **NEW** `src/app/api/collector/poll/route.ts` | Lightweight summary + change-hash + heartbeat |
| **NEW** `src/app/api/collector/pending-backups/route.ts` | Full pending list (called when `/poll` indicates change) |
| **NEW** `src/app/api/collector/servers/route.ts` | Servers table for GUI cache (daily refresh) |
| `src/app/api/collector/heartbeat/route.ts` | Becomes no-op (deprecated, kept for back-compat) |
| `src/app/api/backups/download/[backupId]/route.ts` | Add ledger upsert on entry |
| `src/app/api/backups/confirm/route.ts` | Replace single-status update with ledger upsert + count recompute |
| `src/lib/queries/backups.ts` | New helpers: `getPendingForCollector`, `recomputeDownloadCount`, `markFullyDistributed` |
| **NEW** `src/lib/queries/backup-connector-downloads.ts` | All ledger CRUD |
| `src/lib/sse.ts` | New `sendRevoked(collectorId, backupId)` helper |
| Admin UI — collectors page | Show connection_mode, polling vs SSE indicator |
| Admin UI — backups page | Show `download_count / required_count` column |
| Admin UI — backup detail page | New per-connector ledger panel |

---

## 9. Open questions for Phase 2+

1. **Connector groups / quorum policies.** Today `required_download_count`
   is global. Should production-critical servers require 3 copies and
   dev servers only 1?
2. **Cross-connector verification.** Could connector B verify A's
   download by hash before Monitool deletes? Mostly trust today.
3. **Wake-on-LAN nudge.** If only 1 of N connectors is online by 14:00,
   should Monitool send a WoL packet to bring a second office online?
   Network-political, not technical.
4. **End-to-end encryption.** Today the agent's zip is encrypted at
   rest on Monitool but plaintext on connector disk. Should we wrap
   each backup with a per-server symmetric key the connector holds?
5. **S3 storage mode interaction (Phase C of the main roadmap).** When
   `storage_mode='s3'`, the same ≥N rule applies but the temp delete
   becomes "remove from S3" + "expire pre-signed URLs"; needs a small
   tweak to `cleanup-fully-distributed.ts`.
