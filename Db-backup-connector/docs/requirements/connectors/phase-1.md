# Connector — Phase 1 Plan

> Concrete implementation plan for the Phase 1 connector overhaul.
> Read [`architecture.md`](./architecture.md) first for the design
> reasoning behind each decision.

---

## Goals

1. Replace single-collector dispatch with **≥2-of-N retention** —
   Monitool keeps backup files until at least 2 distinct connectors
   have confirmed download.
2. Make connectors **resilient on flaky office networks** by adding a
   2-minute polling fallback alongside SSE.
3. Support **opportunistic catch-up** when a connector wakes up after
   hours/days offline.
4. Keep the wire surface **small** (4 connector-facing endpoints) and
   the protocol **idempotent**.

## Non-goals (deferred to later phases)

- End-to-end encryption between agent and connector.
- Peer-to-peer transfer (connector A serving to connector B).
- Per-server `required_download_count` overrides in the admin UI.
- Connector-side concurrent downloads (>1 at a time).
- Push notifications / wake-on-LAN to bring connectors online.

---

## 1. Database migrations

### 1.1 New table — `backup_connector_downloads`

```sql
CREATE TABLE backup_connector_downloads (
  id                   INT PRIMARY KEY AUTO_INCREMENT,
  backup_id            INT NOT NULL,
  collector_id         INT NOT NULL,
  state                ENUM('notified','downloading','downloaded','failed')
                          NOT NULL DEFAULT 'notified',
  notified_at          DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  download_started_at  DATETIME NULL,
  downloaded_at        DATETIME NULL,
  bytes_downloaded     BIGINT NULL,
  sha256_verified      TINYINT(1) NULL,
  error_message        TEXT NULL,
  attempts             INT NOT NULL DEFAULT 0,
  created_at           DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at           DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
                          ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_bcd_backup    FOREIGN KEY (backup_id)    REFERENCES backups(id)    ON DELETE CASCADE,
  CONSTRAINT fk_bcd_collector FOREIGN KEY (collector_id) REFERENCES collectors(id) ON DELETE CASCADE,
  UNIQUE KEY uq_backup_collector (backup_id, collector_id),
  KEY idx_collector_state (collector_id, state),
  KEY idx_backup_state    (backup_id, state)
);
```

Purpose: per-connector × per-backup ledger. Drives the polling
endpoint and the ≥N retention check.

### 1.2 Alter `backups`

```sql
ALTER TABLE backups
  ADD COLUMN download_count          INT      NOT NULL DEFAULT 0
    AFTER status,
  ADD COLUMN required_download_count INT      NOT NULL DEFAULT 2
    AFTER download_count,
  MODIFY COLUMN status ENUM(
    'available',         -- not yet assigned to anyone
    'distributing',      -- 1+ confirmed, < required
    'fully_distributed', -- count >= required, temp deleted
    'expired',           -- TTL exceeded, deleted without enough copies
    'failed',            -- delivery failure path
    'partial'            -- partial backup (existing semantic)
  ) NOT NULL DEFAULT 'available';
```

The old `assigned`, `downloading`, `downloaded` overall-status values
go away — that lifecycle now lives **per row** in
`backup_connector_downloads`. Existing rows are migrated:

- `available`            → `available`
- `assigned`             → `available` (will be re-fanned out)
- `downloading`          → `available`
- `downloaded`           → `fully_distributed` (assume done; safe)
- `expired/failed/partial` → unchanged

### 1.3 Alter `collectors` (minor)

```sql
ALTER TABLE collectors
  ADD COLUMN connection_mode ENUM('sse','polling','both') NOT NULL DEFAULT 'both'
    AFTER priority,
  ADD COLUMN last_sse_connected_at DATETIME NULL
    AFTER last_heartbeat_at;
```

`connection_mode` is purely diagnostic — the dispatcher doesn't care,
since `last_heartbeat_at` covers liveness regardless of channel. The UI
shows it on the collectors page for ops insight.

### 1.4 New settings rows

```sql
INSERT INTO settings (key, value) VALUES
  ('backup_min_collector_downloads_to_delete', '2'),
  ('backup_collector_polling_interval_seconds', '120'),
  ('backup_collector_offline_threshold_seconds', '180'),  -- override existing 120
  ('backup_pending_backup_max_age_hours', '72'),
  ('backup_alert_on_under_distributed_after_hours', '24');
```

Existing `backup_collector_offline_threshold_seconds` is bumped from
120 → 180 to accommodate the 2-minute polling cadence + grace.

---

## 2. API surface

> **Full wire contract** lives in [`api-spec.md`](./api-spec.md) — the
> document handed to the connector developer. This section captures
> the **server-side implementation** specifics (SQL, side effects,
> response shape rationale).

The polling design is split into **three tiers** to minimise
unnecessary payload over a 2-minute polling cadence:

```
/poll              ── cheap summary (counters + change-hash)   → every 2 min
/pending-backups   ── full list (called only when /poll signals change)
/servers           ── GUI table cache (called once per day)
```

`/heartbeat` is **deprecated** (still accepted for backwards compat
with old connectors, no-op beyond bumping `last_heartbeat_at`).

| Method | Path | Purpose | Phase 1 status |
| --- | --- | --- | --- |
| POST | `/api/collector/register` | One-time registration | minor: returns `settings` block |
| GET  | `/api/collector/events` | SSE event stream | adds `BACKUP_REVOKED`, `sha256` in `BACKUP_READY` |
| GET  | `/api/collector/poll` | Lightweight summary + heartbeat | **new** |
| GET  | `/api/collector/pending-backups` | Full pending list | **new** |
| GET  | `/api/collector/servers` | Servers table for GUI (daily cached) | **new** |
| POST | `/api/collector/heartbeat` | Liveness ping | deprecated, no-op accept |
| GET  | `/api/backups/download/{backupId}` | Range-supported file download | flips ledger state to `downloading` |
| POST | `/api/backups/confirm` | Idempotent download confirmation | rewritten internally |

### 2.1 `GET /api/collector/poll` (new — every 2 min)

The cheap, frequent call. Tells the connector whether the pending set
changed since last poll. Doubles as heartbeat.

Wire contract: see [`api-spec.md` §2](./api-spec.md). Server-side
implementation:

```sql
-- Bump heartbeat
UPDATE collectors SET last_heartbeat_at = NOW() WHERE id = :collector_id;

-- Compute pending set + change indicators
WITH pending AS (
  SELECT b.id, b.backup_id, b.created_at, b.updated_at, bcd.updated_at AS bcd_updated_at
  FROM backups b
  LEFT JOIN backup_connector_downloads bcd
    ON bcd.backup_id = b.id AND bcd.collector_id = :collector_id
  WHERE b.status IN ('available','distributing')
    AND b.download_count < b.required_download_count
    AND (bcd.state IS NULL OR bcd.state IN ('notified','failed'))
    AND b.created_at > NOW() - INTERVAL :max_age_hours HOUR
)
SELECT
  COUNT(*) AS pending_count,
  SHA1(GROUP_CONCAT(backup_id ORDER BY backup_id SEPARATOR ',')) AS pending_hash,
  MAX(GREATEST(updated_at, COALESCE(bcd_updated_at, '1970-01-01'))) AS last_change_at
FROM pending;
```

Plus one quick query each for:
- `currentlyDownloading` (count of `bcd.state='downloading'` for this collector)
- `downloadedToday` (count of `bcd.state='downloaded' AND DATE(downloaded_at) = CURDATE()`)
- `failedToday` (count of `bcd.state='failed' AND DATE(updated_at) = CURDATE()`)
- `underDistributedSystemWide` (count of `backups WHERE status='distributing'`)

`hasChanges` is computed as `since IS NULL OR since < last_change_at`.

> **Optimisation note**: cache the pending hash + last_change_at per
> collector in Redis (or a small in-process LRU) with a 30-second TTL
> so polling doesn't hit MySQL on every tick when nothing's changing.

### 2.2 `GET /api/collector/pending-backups` (new — on-demand)

Authoritative list. Called by the connector when `/poll` indicates a
change. Server-side has the same SQL the previous draft of this doc
showed (kept here for SQL clarity):

```sql
SELECT b.*, s.server_name, s.project_label
FROM backups b
JOIN servers s ON b.server_id = s.id
LEFT JOIN backup_connector_downloads bcd
  ON bcd.backup_id = b.id AND bcd.collector_id = :collector_id
WHERE b.status IN ('available','distributing')
  AND b.download_count < b.required_download_count
  AND (
    bcd.state IS NULL                       -- never offered to this connector
    OR bcd.state IN ('notified','failed')   -- still owed
  )
  AND b.created_at > NOW() - INTERVAL :max_age_hours HOUR
ORDER BY b.created_at ASC
LIMIT :limit;
```

For each row returned, the server upserts a `notified` ledger row if
not present (so subsequent polls / SSE / dispatcher can see "this
connector has been told"):

```sql
INSERT INTO backup_connector_downloads
  (backup_id, collector_id, state, notified_at)
VALUES (:backup_id, :collector_id, 'notified', NOW())
ON DUPLICATE KEY UPDATE
  notified_at = IF(state IN ('notified','failed'), NOW(), notified_at);
```

The response includes the same `pendingHash` as `/poll` so the
connector can store-then-compare on the next poll without an extra
round trip.

### 2.3 `GET /api/collector/servers` (new — daily cache)

Drives the connector's GUI server table. Called once per day on a
timer, plus on user "Refresh" click. Heavy join, but called rarely.

```sql
-- Active servers + last backup + this connector's history
SELECT
  s.id                     AS server_id,
  s.server_name,
  s.project_label,
  s.is_active,
  GROUP_CONCAT(DISTINCT se.engine ORDER BY se.engine) AS engine_summary,

  -- Last backup
  lb.backup_id             AS last_backup_id,
  lb.created_at            AS last_backup_created_at,
  lb.file_size             AS last_backup_size,
  lb.status                AS last_backup_status,
  lb.sha256                AS last_backup_sha256,

  -- This connector's claim on the last backup
  bcd.state                AS this_connector_last_state,
  bcd.downloaded_at        AS this_connector_last_dl_at,

  -- Lifetime stats for this connector
  (SELECT COUNT(*)         FROM backup_connector_downloads bcd2
     JOIN backups b2 ON bcd2.backup_id = b2.id
     WHERE b2.server_id = s.id AND bcd2.collector_id = :collector_id
       AND bcd2.state = 'downloaded'
  )                        AS lifetime_count,
  (SELECT COALESCE(SUM(b2.file_size), 0) FROM backup_connector_downloads bcd2
     JOIN backups b2 ON bcd2.backup_id = b2.id
     WHERE b2.server_id = s.id AND bcd2.collector_id = :collector_id
       AND bcd2.state = 'downloaded'
  )                        AS lifetime_bytes,

  -- 30-day stats
  (SELECT COUNT(*)         FROM backups b3
     WHERE b3.server_id = s.id AND b3.created_at > NOW() - INTERVAL 30 DAY
  )                        AS backups_30d,
  (SELECT AVG(b3.file_size) FROM backups b3
     WHERE b3.server_id = s.id AND b3.created_at > NOW() - INTERVAL 30 DAY
       AND b3.status = 'fully_distributed'
  )                        AS avg_size_30d
FROM servers s
LEFT JOIN server_engines se ON se.server_id = s.id AND se.is_active = 1
LEFT JOIN backups lb ON lb.id = (
  SELECT id FROM backups WHERE server_id = s.id ORDER BY created_at DESC LIMIT 1
)
LEFT JOIN backup_connector_downloads bcd
  ON bcd.backup_id = lb.id AND bcd.collector_id = :collector_id
WHERE s.is_active = 1
GROUP BY s.id
ORDER BY s.server_name;
```

> **Optimisation**: cache the response in Redis with the connector's
> `collector_id` as part of the key, TTL = 1 hour. Even on a 100-server
> deployment this query takes <100 ms with proper indexes
> (`backups(server_id, created_at)`, `backup_connector_downloads(backup_id, collector_id)`).

### 2.2 `GET /api/backups/download/{backupId}` (state transition added)

Existing semantics preserved (Range header, 200/206, SHA256-Digest
header, etc.). One new server-side side effect:

```sql
-- On request entry, upsert ledger to 'downloading'
INSERT INTO backup_connector_downloads
  (backup_id, collector_id, state, download_started_at, attempts)
VALUES (:backup_id, :collector_id, 'downloading', NOW(), 1)
ON DUPLICATE KEY UPDATE
  state = 'downloading',
  download_started_at = COALESCE(download_started_at, NOW()),
  attempts = attempts + 1;
```

If the row was already `downloaded` for this connector, return
`409 Conflict` (don't let a connector double-download). The client
should call `/confirm` instead.

### 2.3 `POST /api/backups/confirm` (rewritten internally)

#### Request

```json
{
  "backupId": "b1c2d3e4-...",
  "sha256": "5e884898da280471...",
  "bytesDownloaded": 524288000
}
```

#### Response — `200 OK`

```json
{
  "ok": true,
  "fullyDistributed": false,
  "downloadCount": 1,
  "requiredDownloadCount": 2
}
```

#### Server logic

```sql
START TRANSACTION;

-- 1. Upsert ledger row to 'downloaded'
INSERT INTO backup_connector_downloads
  (backup_id, collector_id, state, downloaded_at,
   bytes_downloaded, sha256_verified)
VALUES (:backup_id, :collector_id, 'downloaded', NOW(),
        :bytes, :sha256_match)
ON DUPLICATE KEY UPDATE
  state = 'downloaded',
  downloaded_at = COALESCE(downloaded_at, NOW()),
  bytes_downloaded = :bytes,
  sha256_verified = :sha256_match;

-- 2. Recompute download_count from the ledger (single source of truth)
UPDATE backups b
SET b.download_count = (
  SELECT COUNT(*) FROM backup_connector_downloads
  WHERE backup_id = b.id AND state = 'downloaded'
)
WHERE b.id = :backup_id;

-- 3. If threshold reached, flip status and schedule temp delete
UPDATE backups
SET status = CASE
              WHEN download_count >= required_download_count THEN 'fully_distributed'
              WHEN download_count >  0                       THEN 'distributing'
              ELSE status
             END
WHERE id = :backup_id;

COMMIT;

-- 4. (post-commit, async) if fully_distributed, delete temp file
```

Idempotent — if the connector retries `/confirm` after a network blink,
the `ON DUPLICATE KEY UPDATE` makes it a no-op for the count.

### 2.4 SSE stream payload tweak

Existing `BACKUP_READY` event gains a `sha256` field so the connector
can verify before calling confirm:

```
event: BACKUP_READY
data: {
  "backupId": "b1c2d3e4-...",
  "serverId": 1,
  "serverName": "prod-db-01",
  "projectLabel": "E-Commerce",
  "fileName": "2026-06-03_12-00.zip",
  "fileSize": 157286400,
  "sha256": "5e884898da280471..."
}
```

New event type `BACKUP_REVOKED` (rare): emitted if a backup is deleted
by retention before this connector grabbed it (>72h orphan). Connector
removes it from its queue.

```
event: BACKUP_REVOKED
data: { "backupId": "b1c2d3e4-..." }
```

---

## 3. Dispatcher rewrite

`dispatchBackups` (currently in
`src/lib/cron/dispatch-backups.ts`) is reworked:

### Old logic (single-collector failover)

```
for each available backup:
  pick top-priority online collector not yet attempted
  assign → SSE → wait → next attempt or fail
```

### New logic (fan-out to all online, repeat until N)

```
every 30 s:
  find online collectors:
    last_heartbeat_at > NOW() - 180 s

  for each backup in (status='available' OR 'distributing'):
    if download_count >= required_download_count:
      mark status = 'fully_distributed'; queue temp delete; continue

    for each online connector NOT in ledger as 'downloaded' for this backup:
      upsert ledger row state='notified'
      if connector has SSE channel open:
        emit BACKUP_READY event
      # if no SSE, the connector will see it in its next 2-min poll

  for each backup older than max_age_hours WHERE download_count < required:
    if download_count > 0:
      mark status = 'expired'; alert email; delete temp file
    else:
      mark status = 'failed'; full delivery failure email
```

Notes:

- **No more "assigned to one"** — fan out to every online connector at
  once. Each `/confirm` independently increments `download_count`.
- **No more failover timeout per attempt** — irrelevant when all
  connectors are notified in parallel.
- The dispatcher tick only **notifies**; it never moves files.
- Polling endpoint and dispatcher operate on the same ledger, so
  there's no race: a connector that polls in between two dispatcher
  ticks still gets the latest state.

### New cron — `cleanupFullyDistributedBackups`

Runs every 5 min:

```
for each backup WHERE status='fully_distributed' AND temp_deleted_at IS NULL:
  delete file from temp storage
  set temp_deleted_at = NOW()

for each backup WHERE created_at < NOW() - max_age_hours
                  AND download_count < required_download_count:
  if download_count > 0:
    status = 'expired'; alert email; delete temp
  else:
    status = 'failed'; delivery-failure email; delete temp
```

### New cron — `alertUnderDistributedBackups`

Runs every 30 min:

```
for each backup WHERE status='distributing'
                  AND created_at < NOW() - alert_on_under_distributed_after_hours
                  AND alert_email_sent = 0:
  send "backup awaiting second connector" email
  alert_email_sent = 1
```

This is the operator's "office B is closed today, please check" signal.

---

## 4. Connector app — state machine

### 4.1 High-level lifecycle

```
            ┌─────────────────────┐
            │      STARTUP        │
            └──────────┬──────────┘
                       │ load config + JWT
                       ▼
            ┌─────────────────────┐
            │     REGISTER        │  (first run only)
            └──────────┬──────────┘
                       ▼
            ┌─────────────────────┐
       ┌────►   CONNECTING SSE    │
       │    └──────────┬──────────┘
       │               │ on connect
       │               ▼
       │    ┌─────────────────────┐
       │    │    DUAL ONLINE       │  ◄─ steady state
       │    │  (SSE + polling)     │
       │    └──┬──────────────┬───┘
       │       │              │
       │       │ SSE drops    │ poll error
       │       ▼              ▼
       │    ┌──────────┐  ┌────────────────┐
       └────│ POLLING  │  │  RECONNECTING  │
            │  ONLY     │  │   (backoff)    │
            └────┬─────┘  └────────┬───────┘
                 │                 │
                 └────────►────────┘
                 (recovery: try SSE again every 60 s)
```

### 4.2 Three concurrent loops

| Loop | Cadence | Responsibility |
| --- | --- | --- |
| Discovery | SSE event-driven + 2-min polling | Enqueue new backupIds (dedupe) |
| Download | Continuous, sequential | Pull file, SHA verify, confirm |
| Reconcile | Every 5 min | Catch stuck rows / orphan files |

### 4.3 Local persistence

```
%APPDATA%\Connector\
  config.json            (monitoolUrl, machineName)
  credentials.dat        (JWT, encrypted with DPAPI)
  queue.db               (SQLite — see schema below)
  downloads\
    <backupId>.zip.part  (in-progress)
    <backupId>.zip       (complete, awaiting confirm OR awaiting move)
  logs\
    connector-YYYY-MM-DD.log
```

```sql
-- queue.db
CREATE TABLE queue (
  backup_id     TEXT PRIMARY KEY,
  server_name   TEXT,
  file_name     TEXT,
  file_size     INTEGER,
  sha256        TEXT,
  state         TEXT NOT NULL,  -- queued|downloading|verifying|confirmed|failed
  bytes_done    INTEGER DEFAULT 0,
  attempts      INTEGER DEFAULT 0,
  enqueued_at   INTEGER,
  last_error    TEXT
);
```

### 4.4 Download algorithm pseudocode

```python
def download(backup):
    target = downloads_dir / f"{backup.id}.zip.part"
    while True:
        existing_bytes = target.size if target.exists() else 0
        if existing_bytes >= backup.file_size:
            break  # already done, just verify
        try:
            r = http.get(
                f"/api/backups/download/{backup.id}",
                headers={"Range": f"bytes={existing_bytes}-",
                         "Authorization": f"Bearer {jwt}"},
                stream=True,
            )
            r.raise_for_status()
            with open(target, "ab") as f:
                for chunk in r.iter_content(1024 * 1024):  # 1 MB
                    f.write(chunk)
                    update_progress(backup.id, len(chunk))
            break
        except (NetworkError, TimeoutError) as e:
            log(e); sleep(5 + jitter())  # retry with new Range

    actual_sha = sha256_file(target)
    if actual_sha != backup.sha256:
        target.unlink()
        report_failure(backup.id, "sha256-mismatch")
        return

    final = downloads_dir / backup.file_name
    target.rename(final)
    confirm(backup.id, actual_sha, final.size)  # idempotent retry on failure
    queue_remove(backup.id)
```

---

## 5. Settings — full Phase 1 list

| Key | Default | Used by |
| --- | --- | --- |
| `backup_min_collector_downloads_to_delete` | `2` | Retention rule |
| `backup_collector_polling_interval_seconds` | `120` | Connector polling cadence (returned in API for connector to pick up) |
| `backup_collector_offline_threshold_seconds` | `180` | Dispatcher liveness check (was 120) |
| `backup_pending_backup_max_age_hours` | `72` | Backup TTL when N copies never reached |
| `backup_alert_on_under_distributed_after_hours` | `24` | Alert if `distributing` for too long |
| `backup_failover_timeout_minutes` | *removed* | No longer used (no per-attempt failover) |

---

## 6. Failure-mode matrix (Phase 1)

| Failure | Detection | Action |
| --- | --- | --- |
| Connector SSE drops, polling fine | Polling continues delivering events | None — by design |
| Polling fails too (offline) | `last_heartbeat_at` > 180 s old | Connector excluded from fan-out; resumes on reconnect via catch-up |
| Backup never reaches N copies in TTL | `cleanupFullyDistributedBackups` cron | Mark `expired` if download_count > 0, `failed` if 0; email alert |
| Connector confirms with bad SHA | `sha256_verified = 0` in ledger | Don't increment download_count for this row; dispatcher will keep notifying |
| Connector double-downloads | `/download/{id}` returns 409 if state already 'downloaded' | Connector skips, calls confirm with cached hash if needed |
| Two connectors confirm same backup near-simultaneously | DB transaction serialises the count update | Both succeed; threshold check resolves correctly |
| Monitool restarts mid-distribution | In-memory SSE map cleared | Connectors reconnect SSE in 5 s; polling already covers gap; no data loss (ledger durable) |
| Connector PC blue-screens mid-download | Power loss | On reboot: `.zip.part` file kept; reconcile loop resumes via Range |

---

## 7. Backwards compatibility

The Phase 1 server is backwards-compatible with **old** connectors that
only know SSE + heartbeat + confirm:

- Old connector calls `/heartbeat` → server bumps `last_heartbeat_at`,
  responds `{ ok: true }`. (No-op.)
- Old connector receives `BACKUP_READY` via SSE → downloads → confirms
  → ledger row created on confirm (state = `downloaded` directly).
  Works, but old connector won't see catch-up backups it missed.
- Old connector won't poll → stays "online" only while SSE is up;
  identical to today's behavior.

The new connector binary should be rolled out per-machine; mixed
deployments work, just with the old machines getting reduced
reliability.

---

## 8. Test checklist

Server side:

- [ ] Migration applies cleanly on a populated DB (existing rows
      mapped correctly).
- [ ] `/api/collector/pending-backups` returns expected list given a
      seeded ledger.
- [ ] Polling endpoint upserts `notified` rows on first call.
- [ ] `/api/backups/download/{id}` flips state → `downloading`.
- [ ] `/api/backups/confirm` increments count exactly once even on
      duplicate calls.
- [ ] `download_count >= required` flips status → `fully_distributed`
      and triggers temp file delete.
- [ ] Backup older than `max_age_hours` with 0 downloads → `failed` +
      delivery email.
- [ ] Backup older than `max_age_hours` with 1 download → `expired` +
      alert email.
- [ ] Dispatcher fans out to all online connectors per backup.
- [ ] Old connector with only `/heartbeat` continues to work.

Connector side:

- [ ] First-run registration succeeds.
- [ ] Boot-time: pending-backups call returns 30 backups, all
      enqueued exactly once.
- [ ] Concurrent SSE event for same backupId is deduped against queue.
- [ ] Mid-download network drop: file resumes from correct byte
      offset.
- [ ] SHA mismatch: file deleted, no `/confirm` sent, server eventually
      retries.
- [ ] `/confirm` retry on network blink: server idempotent.
- [ ] Reconcile loop: orphan `.part` file from previous boot is
      resumed.
- [ ] Reconcile loop: `downloading` queue row stuck for 30 min reset
      to `queued`.
- [ ] App restart mid-download: queue + file persist, download
      resumes.

---

## 9. Design Q&A

Captured here so future implementers don't re-litigate decisions we've
already made.

### Q1. Agar SSE events bhejti hi hai to polling kyon?

SSE office networks par silently fail hota hai — proxy buffering,
NAT eviction, AV interception, lid-close zombie sockets. Server thinks
connection is alive, client thinks events will arrive, neither knows
they were dropped. **Polling is the deterministic safety-net** that
guarantees eventual delivery. SSE stays for low latency on the happy
path; polling guarantees correctness when the network lies. Cost is
negligible (one small JSON per 2 min).

### Q2. Download chal raha hai — kya polling continue rahega?

**Yes.** Discovery and Download are independent loops; polling never
blocks on download. The currently-downloading backup won't appear in
the polling response (server flips its ledger row to `downloading`),
so there's no double-pull risk. New backups uploaded by the agent
during a long download are picked up at the next 2-min tick instead
of waiting for the current download to finish. See
[`architecture.md` §3](./architecture.md) for the queue diagram.

### Q3. Heartbeat alag kyon nahi rakha?

Any authenticated request bumps `collectors.last_heartbeat_at` in a
single auth middleware. Polling alone (every 2 min) keeps the
connector well within the 180-second offline threshold. SSE keepalive
acks bump it for SSE-online connectors. A connector that does
neither is correctly considered offline. Dedicated `/heartbeat`
endpoint becomes redundant — kept as a no-op for old connector
binaries during rollout.

### Q4. Server ko kaise pata chalega download complete hua?

Explicit `POST /api/backups/confirm` from the connector. Without it,
the ledger row stays `downloading` and the dispatcher will eventually
re-notify on the next tick. The confirm is **idempotent** —
`UNIQUE (backup_id, collector_id)` plus `ON DUPLICATE KEY UPDATE`
means a retry after a network blink resolves to the same final state.
The connector keeps a "verifying" queue state until confirm succeeds,
so a lost confirm just retries every 30 s without re-downloading the
file.

### Q5. Download chunks mein hota hai kya?

**No application-level chunks for downloads.** The `/download/{id}`
endpoint streams the full file with HTTP `Range` support. The
connector reads the response body in 1 MB application buffers (for
progress UI), but at the wire level it's a single GET with byte-range
resume. Upload (agent → Monitool) **is** chunked because hours-long
uploads need durable per-chunk acks; downloads are typically a few
minutes and benefit nothing from server-side chunk state.

### Q6. Two connectors confirm same backup at the same instant — race?

Safe. The confirm transaction takes a row-level lock on
`backups.id`, recomputes `download_count` from the ledger via
`COUNT(*)`, and updates atomically. Both confirms succeed; the second
sees the just-committed value of 1 and writes 2. Neither overwrites
nor double-counts.

### Q7. Why ≥2 and not ≥1 like today?

A single confirmed copy is a single point of failure. If the only
connector that ever downloaded yesterday's backup has a disk failure
tonight, the backup is lost — Monitool already deleted its temp
copy. Requiring ≥2 distinct connector confirmations gives geographic
redundancy across offices/PCs at near-zero infrastructure cost.

### Q8. What if only 1 connector ever comes online for a backup?

The backup sits in `status='distributing'` indefinitely (subject to
TTL). At 24 h an alert email fires. At 72 h (`max_age_hours`) the
backup is marked `expired` and the temp file is deleted with a
delivery-failure email. Operator action — get a second office online
or temporarily lower `required_download_count` to 1.

### Q9. Old connectors during rollout — do they break?

No. Phase 1 server is backwards compatible:

- Old connector calls `/heartbeat` → server bumps `last_heartbeat_at`
  and responds `{ ok: true }`. Pure no-op.
- Old connector receives `BACKUP_READY` over SSE → downloads →
  `/confirm` → ledger row inserted with `state='downloaded'`
  directly (skipping the `notified → downloading` transitions).
  Counts the same. The old connector just won't benefit from
  catch-up polling — it'll only see backups during its SSE-online
  window. New connector binary fixes that.

---

## 10. Rollout sequence

1. Apply DB migration (`backup_connector_downloads`, alter `backups`,
   alter `collectors`, new settings).
2. Deploy server with new endpoints + dispatcher + cleanup crons. Old
   connectors keep working (backwards compat).
3. Build & sign new connector binary.
4. Pilot rollout to 2 office PCs in different networks.
5. Verify ≥2-of-N working in production for 1 week.
6. Roll out to remaining connectors.
7. Deprecate `/api/collector/heartbeat` in next phase doc; remove from
   binary in following release.
