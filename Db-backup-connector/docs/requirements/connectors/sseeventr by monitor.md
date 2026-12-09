Connector SSE Events Reference
Monitool connector (collector) ke liye Server-Sent Events (SSE) ka endpoint:

GET /api/collector/events
Authentication: collector JWT (Authorization: Bearer <token>), same as other /api/collector/* routes.

Yeh document batata hai ke kaun se SSE events connector ko bheje jaate hain aur har event ke data payload mein kya hota hai.

Wire format
Har named event is format mein aata hai:

event: <EVENT_NAME>
data: <JSON>

Content-Type: text/event-stream
Har 30 second par ek comment keepalive bhi aata hai (named event nahi):
: keepalive

Keepalive proxies ko connection alive rakhta hai aur server side par last_heartbeat_at refresh karta hai.

Event summary
Event	Kab bheja jata hai	Source file
connected	SSE stream open hote hi (handshake)	src/app/api/collector/events/route.ts
BACKUP_READY	Naya / pending backup connector ko offer hota hai	src/lib/cron/dispatch-backups.ts
BACKUP_REVOKED	Backup expire / fail ho kar queue se hata diya jata hai	src/lib/cron/cleanup-fully-distributed.ts
(keepalive)	Har 30s — comment frame, JSON data nahi	src/app/api/collector/events/route.ts
Note: SSE best-effort hai. Agar connector connected nahi hai to event drop ho sakta hai. Connector apni next /api/collector/pending-backups ya /api/collector/poll call se same backup list le sakta hai.

1. connected
Kab: Connector GET /api/collector/events successfully connect karta hai.

Purpose: JWT accept ho gaya aur stream live hai. Connector is se clock drift bhi check kar sakta hai.

Payload
{
  "collectorId": "550e8400-e29b-41d4-a716-446655440000",
  "serverTime": "2026-06-18T10:30:00.000Z"
}
Field	Type	Description
collectorId	string (UUID)	Connector ka public ID (JWT sub claim se match karta hai)
serverTime	string (ISO 8601 UTC)	Server ka current time jab stream open hua
2. BACKUP_READY
Kab: Backup dispatcher har ~30s tick par chalta hai. Jab koi backup abhi bhi distribute hona baaki ho (available / distributing) aur connector online ho, to us connector ko notify kiya jata hai.

Trigger conditions (server side):

Backup: status IN ('available','distributing') AND download_count < required_download_count AND TTL ke andar
Connector: is_active = 1 AND last_heartbeat_at threshold ke andar (online)
Connector ne is backup ko pehle confirm nahi kiya
Side effect: Server backup_connector_downloads table mein notified ledger row upsert karta hai (idempotent).

Payload
{
  "backupId": "bkp_abc123",
  "serverId": 42,
  "serverName": "prod-mysql-01",
  "projectLabel": "Acme Corp",
  "fileName": "backup_2026-06-18.sql.zip",
  "fileSize": 104857600,
  "sha256": "a1b2c3d4e5f6...",
  "createdAt": "2026-06-18T09:00:00.000Z",
  "priority": "normal"
}
Field	Type	Description
backupId	string	Backup ka unique public ID (backups.backup_id)
serverId	number	Internal server row ID
serverName	string | null	Human-readable server name
projectLabel	string | null	Project / client label
fileName	string	Backup zip file ka naam
fileSize	number	File size bytes mein
sha256	string	SHA-256 hash (integrity verify ke liye)
createdAt	string (ISO 8601 UTC)	Jab backup Monitool par create hua
priority	string	Abhi hamesha "normal" (Phase 1)
/pending-backups se alignment
BACKUP_READY ka core backup object GET /api/collector/pending-backups response ke har backup item ke saath byte-for-byte align rehna chahiye (createdAt ISO string, same field names).

/pending-backups extra fields bhi deta hai jo SSE mein nahi hain:

Sirf /pending-backups mein	Type
ageSeconds	number
downloadCount	number
requiredDownloadCount	number
ledgerState	string ("notified", "downloading", etc.)
attempts	number
Connector recommendation: BACKUP_READY milne par queue mein add karo; full state ke liye /pending-backups authoritative source hai.

3. BACKUP_REVOKED
Kab: Cleanup cron (~5 min) koi backup TTL cross karne ke baad expired ya failed mark karta hai. Tab sab connected connectors ko broadcast hota hai taake woh apni local queue se row hata dein.

Purpose: Connector partial download ya pending queue entry drop kare; dubara retry na kare.

Payload
{
  "backupId": "bkp_abc123",
  "reason": "expired"
}
Field	Type	Description
backupId	string	Revoke hone wala backup ID
reason	string	Kyon revoke hua — see table below
reason values
Value	Kab use hota hai
"expired"	TTL cross ho gaya, lekin kam se kam 1 connector ne confirm kar liya tha (partial distribution)
"failed"	TTL cross ho gaya aur zero connectors ne confirm kiya (total delivery failure)
"force_delete"	Code mein supported hai (admin force-delete ke liye), lekin abhi kisi route se trigger nahi hota
Connector action: Local queue + partial download files hata do. Agar backup pehle se confirm ho chuka ho to event ignore kar sakte ho.

4. Keepalive (comment frame)
Kab: Har 30 second jab stream open ho.

Format:

: keepalive

Named event: nahi — standard SSE comment
Server side: last_heartbeat_at DB mein update hota hai
SSE-only connectors (connection_mode = 'sse') is se "online" rehte hain bina /poll ke
Connection lifecycle
Connector                    Monitool
   |                            |
   |--- GET /collector/events -->|
   |<-- event: connected --------|
   |<-- : keepalive (every 30s) -|
   |<-- event: BACKUP_READY -----|  (dispatcher tick, ~30s)
   |<-- event: BACKUP_REVOKED ---|  (cleanup cron, rare)
   |                            |
   |--- (disconnect / timeout) --|
   |                            | mark offline if connection_mode='sse'
Disconnect behavior
Stream band hone par connector registry se hata diya jata hai (removeCollectorConnection)
Agar connection_mode = 'sse' hai to connector turant offline mark ho sakta hai
Agar connection_mode = 'both' hai to polling heartbeat online status maintain kar sakti hai
Multi-instance note
SSE connections in-memory per Node.js process hain (src/lib/sse.ts). Server restart ya multiple replicas par:

Connector auto-reconnect karta hai
Dispatcher next tick par dubara BACKUP_READY bhej sakta hai (ledger idempotent hai)
Code references
File	Role
src/lib/sse.ts	Connection registry, sendToCollector, sendRevoked, broadcastRevoked
src/app/api/collector/events/route.ts	SSE endpoint, connected event, keepalive
src/lib/cron/dispatch-backups.ts	BACKUP_READY dispatcher
src/lib/cron/cleanup-fully-distributed.ts	BACKUP_REVOKED broadcast on TTL expiry
src/app/api/collector/pending-backups/route.ts	Polling fallback — same backup fields
Quick checklist for connector implementers
GET /api/collector/events open rakho (reconnect on drop)
connected → store collectorId, optional clock sync via serverTime
BACKUP_READY → queue mein add karo, download start karo (GET /api/backups/download/:backupId)
BACKUP_REVOKED → queue + partial files cleanup
Agar SSE miss ho jaye → /api/collector/poll + /api/collector/pending-backups fallback use karo