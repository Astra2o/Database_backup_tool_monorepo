import https from "node:https";
import { createHash } from "node:crypto";
import { decryptSecret } from "@/lib/crypto";
import type { AgentRow, AgentSystemInfo } from "@/lib/types";

/**
 * Agent HTTPS client.
 *
 * Agents serve their HTTP API over HTTPS using a self-signed certificate
 * generated on first run (no domain / Let's Encrypt required). At
 * registration time the agent sends Monitool the SHA-256 fingerprint of
 * its certificate; every outbound call from Monitool verifies the
 * presented cert matches that pinned fingerprint (TOFU).
 *
 * Authentication is symmetric to the inbound agent → Monitool flow:
 * Monitool sends a per-agent bearer secret (issued at registration,
 * stored encrypted in MySQL) in the `Authorization` header. The agent
 * verifies that bearer before honoring the request.
 */

/** Default per-request timeout (ms). Override per call if needed. */
const DEFAULT_TIMEOUT_MS = 15_000;

export interface AgentCallTarget {
  endpoint_url: string;
  cert_fingerprint: string;
  monitool_secret_encrypted: string;
}

export interface AgentCallResult<T = unknown> {
  ok: boolean;
  status: number;
  body: T | null;
  rawBody: string;
  error?: string;
}

/**
 * Normalises an SHA-256 fingerprint to plain uppercase hex (no colons,
 * no whitespace). Both `AB:CD:…` and `abcd…` are accepted on input.
 */
function normalizeFingerprint(fp: string): string {
  return fp.replace(/[^0-9a-fA-F]/g, "").toUpperCase();
}

/**
 * Compute the SHA-256 fingerprint of a DER-encoded certificate buffer.
 */
function sha256Fingerprint(der: Buffer): string {
  return createHash("sha256").update(der).digest("hex").toUpperCase();
}

function pickAgentTarget(agent: Pick<
  AgentRow,
  "endpoint_url" | "cert_fingerprint" | "monitool_secret_encrypted"
>): AgentCallTarget | null {
  if (
    !agent.endpoint_url ||
    !agent.cert_fingerprint ||
    !agent.monitool_secret_encrypted
  ) {
    return null;
  }
  return {
    endpoint_url: agent.endpoint_url,
    cert_fingerprint: agent.cert_fingerprint,
    monitool_secret_encrypted: agent.monitool_secret_encrypted,
  };
}

interface InternalCallOpts {
  method: "GET" | "POST";
  path: string;
  body?: unknown;
  timeoutMs?: number;
}

async function callAgent<T = unknown>(
  target: AgentCallTarget,
  opts: InternalCallOpts
): Promise<AgentCallResult<T>> {
  const baseUrl = target.endpoint_url.replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(baseUrl + opts.path);
  } catch {
    return {
      ok: false,
      status: 0,
      body: null,
      rawBody: "",
      error: `Invalid agent endpoint_url: ${target.endpoint_url}`,
    };
  }

  if (url.protocol !== "https:") {
    return {
      ok: false,
      status: 0,
      body: null,
      rawBody: "",
      error: `Agent endpoint must be HTTPS, got ${url.protocol}`,
    };
  }

  const expectedFingerprint = normalizeFingerprint(target.cert_fingerprint);
  let monitoolSecret: string;
  try {
    monitoolSecret = decryptSecret(target.monitool_secret_encrypted);
  } catch (err) {
    return {
      ok: false,
      status: 0,
      body: null,
      rawBody: "",
      error: `Failed to decrypt monitool_secret: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }

  const bodyBuffer =
    opts.body === undefined
      ? undefined
      : Buffer.from(JSON.stringify(opts.body), "utf8");

  return new Promise<AgentCallResult<T>>((resolve) => {
    const req = https.request(
      {
        hostname: url.hostname,
        port: url.port || 443,
        path: url.pathname + url.search,
        method: opts.method,
        headers: {
          Authorization: `Bearer ${monitoolSecret}`,
          "User-Agent": "Monitool/1.0",
          ...(bodyBuffer
            ? {
                "Content-Type": "application/json",
                "Content-Length": bodyBuffer.length,
              }
            : {}),
        },
        // Self-signed agents fail the default CA chain; the pin below
        // enforces identity instead.
        rejectUnauthorized: false,
        checkServerIdentity: (_host, cert) => {
          if (!cert?.raw) {
            return new Error("Agent did not present a certificate");
          }
          const presented = sha256Fingerprint(cert.raw);
          if (presented !== expectedFingerprint) {
            return new Error(
              `Cert fingerprint mismatch: expected ${expectedFingerprint}, got ${presented}`
            );
          }
          return undefined;
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          const status = res.statusCode ?? 0;
          let parsed: T | null = null;
          if (raw.length > 0) {
            try {
              parsed = JSON.parse(raw) as T;
            } catch {
              // Leave parsed as null; caller can inspect rawBody.
            }
          }
          resolve({
            ok: status >= 200 && status < 300,
            status,
            body: parsed,
            rawBody: raw,
          });
        });
      }
    );

    req.setTimeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, () => {
      req.destroy(new Error(`Agent call timed out after ${opts.timeoutMs ?? DEFAULT_TIMEOUT_MS}ms`));
    });

    req.on("error", (err) => {
      resolve({
        ok: false,
        status: 0,
        body: null,
        rawBody: "",
        error: err.message,
      });
    });

    if (bodyBuffer) req.write(bodyBuffer);
    req.end();
  });
}

// ─── Public helpers ────────────────────────────────────────────────

export interface AgentHealthBody {
  /**
   * When true, this is also a backup-trigger call. Agent must validate
   * its current state and, if idle, start the backup in the background
   * before returning. If already running another job, return
   * `status: "busy"` and Monitool will retry later.
   */
  takeBackup: boolean;
  jobId?: string;
  scheduledFor?: string; // UTC ISO
  /**
   * Plaintext password (printable ASCII) the agent must use to encrypt
   * the produced backup zip. Omitted / empty string = produce an
   * unencrypted zip (legacy behaviour). Travels over the same TLS +
   * cert-pinned + bearer-auth channel that engine passwords already
   * use, so no extra application-layer encryption is required. See
   * `docs/db-backup/agent-api.md` §A.
   */
  zipPassword?: string;
}

export interface AgentHealthResponse {
  status: "ok" | "busy" | string;
  version?: string;
  uptimeSeconds?: number;
}

/**
 * Single combined health + optional backup-trigger call.
 *
 * This replaces the prior split between a `GET /health` ping and a
 * separate `POST /backup/start`. The dispatcher calls this with
 * `takeBackup: true` at the scheduled time; the manual dashboard
 * button calls it with `takeBackup: false` purely as a liveness probe.
 *
 * The HTTPS handshake + 2xx response is the implicit liveness signal —
 * no separate /health pre-check is needed before triggering a backup.
 */
export async function callAgentHealth(
  agent: Pick<
    AgentRow,
    "endpoint_url" | "cert_fingerprint" | "monitool_secret_encrypted"
  >,
  body: AgentHealthBody = { takeBackup: false },
  timeoutMs = 10_000
): Promise<AgentCallResult<AgentHealthResponse>> {
  const target = pickAgentTarget(agent);
  if (!target) {
    return {
      ok: false,
      status: 0,
      body: null,
      rawBody: "",
      error: "Agent is missing endpoint_url / cert_fingerprint / monitool_secret",
    };
  }
  return callAgent<AgentHealthResponse>(target, {
    method: "POST",
    path: "/api/v1/health",
    body,
    timeoutMs,
  });
}

// ─── Engine config push (Phase B) ─────────────────────────────────
//
// Wire shapes mirror `docs/db-backup/agentenginsideapi.md` exactly.
// The agent generates them from `internal/api/probe.go` /
// `internal/api/client.go`; if anything here drifts, that doc + the
// agent code are the source of truth.

/**
 * One engine entry in the request body. Note that the new contract
 * does NOT carry `is_active` — Monitool filters inactive engines out
 * before pushing so the agent only ever sees engines it should probe
 * + back up. Per the spec, unknown extra fields are silently dropped
 * by the agent's JSON decoder.
 */
export interface AgentEnginesUpdatePushEngine {
  engine: "mysql" | "postgres" | "mongo";
  host: string;
  port: number;
  username: string;
  /** Decrypted plaintext (TLS protects in transit). May be `""` for trust-auth setups. */
  password?: string;
  /**
   * MongoDB only — opaque connection-string style hint
   * (e.g. `"authSource=admin"`). Ignored for MySQL/Postgres. `null`
   * when unset.
   */
  auth_options?: string | null;
  /** If non-empty, ONLY these databases are dumped. `null` / `[]` = all. */
  include_databases?: string[] | null;
  /** Databases to skip even if they would otherwise be included. */
  exclude_databases?: string[] | null;
}

export interface AgentEnginesUpdateBody {
  /** Full canonical snapshot. `[]` clears the agent's cache. */
  engines: AgentEnginesUpdatePushEngine[];
  /** Advisory CLI install hint, keyed by group (`mysql`/`postgres`/`mongo`). */
  tool_paths_hint?: Record<string, string>;
  /** `false` = replace cache without probing. Defaults to `true` agent-side. */
  probe?: boolean;
  /** Per-engine hard cap, ms. Recommended 1000-15000. Defaults to 5000. */
  probe_timeout_ms?: number;
  /** Echoed back unchanged in the response — use a ULID/UUID for traceability. */
  request_id?: string;
}

/** `probes[].status` enum — see `agentenginsideapi.md` §4. */
export type AgentProbeStatus =
  | "ok"
  | "config_invalid"
  | "tcp_unreachable"
  | "auth_failed"
  | "tool_missing"
  | "tool_error"
  | "timeout"
  | "unsupported";

/** `probes[].errorCode` enum — see `agentenginsideapi.md` §5. */
export type AgentProbeErrorCode =
  | "ENGINE_CONFIG_INVALID"
  | "BACKUP_ENGINE_UNSUPPORTED"
  | "BACKUP_CONN_FAILED"
  | "BACKUP_AUTH_FAILED"
  | "BACKUP_TOOL_NOT_INSTALLED"
  | "BACKUP_TOOL_EXEC_FAILED"
  | "BACKUP_PROBE_TIMEOUT";

/** `probes[].toolDiscoveredVia` enum — see `agentenginsideapi.md` §6. */
export type AgentToolDiscoveredVia =
  | "saved"
  | "monitool"
  | "path"
  | "known"
  | "glob"
  | "walk"
  | "manual";

/**
 * Per-engine probe outcome. Returned in the SAME ORDER as the request's
 * `engines[]` so callers can correlate by index. See `§3.4` of the
 * agent doc for field-level semantics.
 */
export interface AgentEngineProbe {
  /** Display string `"<engine>@<host>:<port>"`. Safe to render verbatim. */
  label: string;
  engine: string;
  host: string;
  port: number;
  /** `true` only if every stage passed (validate → TCP → tool resolve → auth → version query). */
  ok: boolean;
  status: AgentProbeStatus | string;
  /** Present only when `ok: false`. */
  errorCode?: AgentProbeErrorCode | string;
  /** Truncated stderr (max 256 chars, ANSI stripped). Present only when `ok: false`. */
  error?: string;
  /** Platform-specific remediation. Present only when `ok: false`. */
  hint?: string;
  /** Wall time spent on this probe, in milliseconds. */
  durationMs: number;
  /** Absolute path to the CLI tool used (`mysql.exe`, `psql`, `mongosh`, …). */
  toolResolved?: string;
  /** `--version` string reported by the tool. */
  toolVersion?: string;
  toolDiscoveredVia?: AgentToolDiscoveredVia | string;
  /** `true` when the resolved directory differs from the previous cached value. */
  toolPathChanged: boolean;
  /** Previous cached directory — only present when `toolPathChanged: true`. */
  toolPreviousPath?: string;
  /** Engine version string. Only present when `status: "ok"`. */
  serverVersion?: string;
  /** Non-system database count. Only present when `status: "ok"`. */
  dbCount?: number;
}

export interface AgentEnginesUpdateSummary {
  /** Same as top-level `count`. */
  total: number;
  /** Probes where `ok: true`. */
  healthy: number;
  /** Probes where `ok: false`. `total = healthy + failed`. */
  failed: number;
}

/**
 * Successful response (HTTP 200) from `POST /api/v1/engines/update`.
 * Probe failures appear as `ok: false` inside individual `probes[]`
 * entries — the top-level `ok` only indicates the cache replace.
 */
export interface AgentEnginesUpdateResponse {
  /** `true` if the cache was replaced. Probe-level failures don't flip this. */
  ok: boolean;
  /** Number of engines now in the cache (mirrors request `engines.length`). */
  count: number;
  /** `true` if probes ran. `false` when request had `probe: false` — `probes[]` is omitted in that case. */
  probed: boolean;
  summary: AgentEnginesUpdateSummary;
  /** Same order as the request's `engines[]`. Omitted when `probed: false`. */
  probes?: AgentEngineProbe[];
  /** Free-form operational warnings; render as a banner. May be `[]`. */
  warnings: string[];
  /** Hint resolution outcome — `null` when no hint was supplied. */
  hint_accepted?: boolean | null;
  /** Human-readable summary of which hints were rejected, if `hint_accepted: false`. */
  hint_error?: string | null;
  /** Host OS / distro / arch — drives install hints in the dashboard. */
  system: AgentSystemInfo;
  /** SemVer of the running agent binary, e.g. `"1.0.0"`. */
  agent_version: string;
  /** Echo of `request_id` from the request, if it was supplied. */
  request_id?: string;
  /** RFC-3339 UTC timestamp the cache replace completed. */
  engines_updated_at: string;
}

/**
 * Push the canonical engines snapshot to the agent. Called by Monitool
 * whenever an admin adds/edits/removes an engine, and on agent
 * reconnect (best-effort sync).
 *
 * The agent endpoint is `POST /api/v1/engines/update` with bearer auth.
 * Per the spec, the agent budgets ~15s for probing internally; we
 * allow 30s wall-clock to cover cross-internet latency. If the push
 * fails (agent offline, network blip, etc.) callers should log it and
 * rely on the agent's own `GET /api/agent/engines` pull at boot /
 * reconnect as the fallback.
 */
export async function callAgentUpdateEngines(
  agent: Pick<
    AgentRow,
    "endpoint_url" | "cert_fingerprint" | "monitool_secret_encrypted"
  >,
  body: AgentEnginesUpdateBody,
  timeoutMs = 30_000
): Promise<AgentCallResult<AgentEnginesUpdateResponse>> {
  const target = pickAgentTarget(agent);
  if (!target) {
    return {
      ok: false,
      status: 0,
      body: null,
      rawBody: "",
      error: "Agent is missing endpoint_url / cert_fingerprint / monitool_secret",
    };
  }
  return callAgent<AgentEnginesUpdateResponse>(target, {
    method: "POST",
    path: "/api/v1/engines/update",
    body,
    timeoutMs,
  });
}

// ─── Upload permit (Phase E) ──────────────────────────────────────

export interface AgentUploadNowBody {
  /** UUID of the `backup_jobs` row whose local zip is now permitted to upload. */
  jobId: string;
}

export interface AgentUploadNowResponse {
  /**
   * `"ok"` — agent has started the upload in the background. Agent
   * must respond synchronously within the 15s timeout, then run the
   * usual `/api/backups/init|chunk|complete` flow against Monitool.
   *
   * `"missing"` — agent looked for the local zip for `jobId` but
   * couldn't find it (process crashed before persisting, disk pruned,
   * already uploaded etc). Monitool will mark the job failed so the
   * operator knows to re-trigger. Treat as an immediate, no-retry
   * failure on Monitool's side.
   */
  status: "ok" | "missing" | string;
}

/**
 * Hands the agent an upload permit for a single `local_ready` job.
 *
 * Issued by the upload-permit dispatcher when there is free capacity
 * within `backup_upload_max_concurrent`. On `ok` the agent starts the
 * existing chunk upload pipeline in the background; on `missing` the
 * permit can't be honored and Monitool gives up on this row.
 *
 * The 15-second timeout matches `/api/v1/health` — agents must respond
 * synchronously and queue the actual upload work in a goroutine.
 */
export async function callAgentUploadNow(
  agent: Pick<
    AgentRow,
    "endpoint_url" | "cert_fingerprint" | "monitool_secret_encrypted"
  >,
  body: AgentUploadNowBody,
  timeoutMs = 15_000
): Promise<AgentCallResult<AgentUploadNowResponse>> {
  const target = pickAgentTarget(agent);
  if (!target) {
    return {
      ok: false,
      status: 0,
      body: null,
      rawBody: "",
      error: "Agent is missing endpoint_url / cert_fingerprint / monitool_secret",
    };
  }
  return callAgent<AgentUploadNowResponse>(target, {
    method: "POST",
    path: "/api/v1/upload-now",
    body,
    timeoutMs,
  });
}

// ─── Job status pull (Phase F) ────────────────────────────────────
//
// Narrow reconciliation pull. Used only by `reconcileInflightJobs` to
// rescue rows stuck in `claimed` after the agent's `/api/agent/*`
// callbacks couldn't reach Monitool. See `docs/db-backup/agent-api.md`
// §D and the "Phase F job reconciliation" subsection of "Dispatch /
// retry behaviour" for the full contract.

/**
 * One agent-side state for a job log record. Mirrors the wire shape
 * documented in §D — note this is the AGENT's state, not Monitool's
 * `backup_jobs.status`. Mapping happens in the reconciler.
 */
export type AgentJobState =
  | "running"
  | "local_ready"
  | "uploading"
  | "done"
  | "error_fatal";

/**
 * Last error the agent observed for this job. `fatal: true` is
 * Monitool's signal to mark the row `failed` and email; `fatal: false`
 * means "transient, agent is still retrying" — Monitool refreshes the
 * timestamp and waits.
 */
export interface AgentJobLastError {
  /**
   * Free-form code. Documented values:
   *  - `MONITOOL_UNREACHABLE` / `MONITOOL_HTTP_4XX` / `MONITOOL_HTTP_5XX`
   *    (transient — `fatal: false`)
   *  - `DB_CONNECTION_FAILED` / `DUMP_TOOL_FAILED` / `COMPRESS_FAILED` /
   *    `DISK_FULL` / `LOCAL_HASH_MISMATCH` (fatal — `fatal: true`)
   * Unknown codes are tolerated; Monitool defers to `fatal`.
   */
  code: string;
  endpoint?: string;
  httpStatus?: number;
  message: string;
  fatal: boolean;
  occurredAt: string;
  attempts: number;
}

/**
 * Backup manifest as the agent has it on local disk. Same shape as the
 * `/api/agent/backup-ready` request body so the reconciler can hand it
 * straight to `markJobLocalReady` without translation.
 */
export interface AgentJobManifest {
  sizeBytes: number;
  sha256: string;
  dbCount?: number | null;
  partial?: boolean;
  partialReason?: string | null;
}

export interface AgentJobStatusResponse {
  jobId: string;
  state: AgentJobState;
  createdAt: string;
  updatedAt: string;
  manifest?: AgentJobManifest;
  lastError?: AgentJobLastError;
}

/**
 * Read the agent's persisted record for a single job. Phase F
 * reconciler uses this to recover `claimed` rows whose
 * `POST /api/agent/backup-ready` callback never reached Monitool
 * (deploy mid-flight, route rename, transient outage).
 *
 * Result interpretation:
 *  - `ok: true, status: 200` → use `body.state` / `body.manifest` /
 *    `body.lastError` to decide rescue / fail / refresh per the
 *    action matrix in `reconcileInflightJobs`.
 *  - `ok: false, status: 404` → agent has no record of `jobId`;
 *    Monitool fails the job and emails the operator.
 *  - `ok: false, status: 0/5xx/timeout` → agent unreachable; reconciler
 *    skips and lets `cleanupStaleUploads`'s 30-minute reaper handle
 *    the silence path. Don't double-count.
 *
 * The 10-second timeout matches the manual `/api/v1/health` ping —
 * the agent's job-log lookup is local (no DB / network) so 10s is a
 * generous upper bound that still keeps a stalled tick from blocking
 * the rest of the reconcile fan-out.
 */
export async function callAgentJobStatus(
  agent: Pick<
    AgentRow,
    "endpoint_url" | "cert_fingerprint" | "monitool_secret_encrypted"
  >,
  jobId: string,
  timeoutMs = 10_000
): Promise<AgentCallResult<AgentJobStatusResponse>> {
  const target = pickAgentTarget(agent);
  if (!target) {
    return {
      ok: false,
      status: 0,
      body: null,
      rawBody: "",
      error: "Agent is missing endpoint_url / cert_fingerprint / monitool_secret",
    };
  }
  return callAgent<AgentJobStatusResponse>(target, {
    method: "GET",
    path: `/api/v1/jobs/${encodeURIComponent(jobId)}/status`,
    timeoutMs,
  });
}
