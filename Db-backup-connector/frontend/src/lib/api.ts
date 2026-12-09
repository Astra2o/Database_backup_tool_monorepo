// Thin TypeScript wrapper around the methods Wails generates on the
// `window.go.app.Bindings` object. Wails creates these shims at build
// time from `internal/app/bindings.go`; we hand-mirror the shapes here
// so the React components have types without depending on the
// generated `wailsjs/` files (which only exist after a `wails dev` /
// `wails build` step).

export type Priority = "high" | "normal" | "low";

export interface SetupStatus {
  registered: boolean;
  monitoolUrl: string;
  machineName: string;
  collectorId: string;
  tokenExpiresAt: string;
  appDirectory: string;
  bootedAt: string;
}

export interface RegistrationRequest {
  monitoolUrl: string;
  activationKey: string;
  machineName: string;
}

export interface RegistrationResult {
  collectorId: string;
  tokenExpiresAt: string;
  pollIntervalSeconds: number;
}

export interface Settings {
  monitoolUrl: string;
  machineName: string;
  downloadPath: string;
  pollIntervalSeconds: number;
  parallelDownloads: number;
  maxAttempts: number;
  sseEnabled: boolean;
  pollingEnabled: boolean;
  // defaultRetentionDays is the daily-tier window in days (1..30).
  // Per-server override on the Servers page only affects this tier.
  defaultRetentionDays: number;
  // weeklyRetentionCount keeps one Sunday backup for each of the last
  // N Sundays beyond the daily window. Allowed values: 4 | 8 | 12.
  weeklyRetentionCount: number;
  // yearlyRetentionSlots distributes monthly-anchor snapshots across
  // the last 12 months. 12 = month-end only; 24 = 15th + month-end;
  // 36 = 10th + 20th + month-end.
  yearlyRetentionSlots: number;
  minFreeDiskGB: number;
  autoStartOnLogin: boolean;
  notificationsEnabled: boolean;
  certPinSha256: string;
  organiseByServer: boolean;
  verifyChecksumOnReplay: boolean;
  debugLogging: boolean;
}

export interface ServerOverride {
  serverId: number;
  serverName: string;
  retentionDays?: number | null;
  priorityOverride?: Priority | null;
  notes: string;
  updatedAt: string;
}

export interface ServerRow {
  serverId: number;
  serverName: string;
  projectLabel: string;
  isActive: boolean;
  engineSummary: string;
  lastBackup?: {
    backupId: string;
    createdAt: string;
    fileSize: number;
    status: string;
    sha256: string;
  } | null;
  thisConnector: {
    downloadedThisBackup: boolean;
    downloadedAt?: string | null;
    totalDownloadsAllTime: number;
    totalSizeBytesAllTime: number;
  };
  stats: {
    backupsLast30Days: number;
    successRateLast30Days?: number | null;
    avgSizeBytes?: number | null;
  };
}

export type QueueState =
  | "queued"
  | "downloading"
  | "verifying"
  | "confirming"
  | "completed"
  | "failed"
  | "revoked";

export interface QueueItem {
  backupId: string;
  serverId: number;
  serverName: string;
  projectLabel: string;
  fileName: string;
  fileSize: number;
  sha256: string;
  priority: Priority;
  state: QueueState;
  bytesDone: number;
  attempts: number;
  lastError: string;
  createdAtRemote: string;
  enqueuedAt: string;
  startedAt?: string | null;
  completedAt?: string | null;
  filePath: string;
}

export type HistoryOutcome = "success" | "failed" | "sha_mismatch" | "revoked";

export interface HistoryItem {
  id: number;
  backupId: string;
  serverId: number;
  serverName: string;
  fileName: string;
  fileSize: number;
  sha256: string;
  filePath: string;
  // backupCreatedAt is the actual creation date on the source DB —
  // this is what the tiered retention classifier uses, not downloadedAt.
  // The History UI may render it alongside downloadedAt to make the
  // distinction obvious.
  backupCreatedAt: string;
  downloadedAt: string;
  durationMs: number;
  outcome: HistoryOutcome;
  errorMessage: string;
  retentionExpiresAt?: string | null;
  purgedAt?: string | null;
  // tier is filled by GetServerBackups so the Servers tab can group /
  // filter on-disk backups by which retention rule is keeping them
  // alive. Other endpoints (GetHistory) leave it empty.
  tier?: BackupTier;
}

// BackupTier mirrors retention.Tier* constants in the Go side.
// "expired" means the row is on disk but no tier currently claims it
// — the next sweep will mark it for purge.
export type BackupTier = "daily" | "weekly" | "yearly" | "expired";

export interface HistoryFilter {
  serverId?: number | null;
  outcome?: HistoryOutcome | "";
  limit?: number;
}

export interface ServerBackupsResult {
  items: HistoryItem[];
  effectiveRetentionDays: number;
  weeklyRetentionCount: number;
  yearlyRetentionSlots: number;
  hasOverride: boolean;
  totalCount: number;
}

export type ConnectionMode = "dual" | "sse" | "polling" | "offline";

export type ConnectionErrorReason =
  | "proxy_offline"
  | "network"
  | "auth"
  | "server"
  | "client"
  | "unknown";

export interface ConnectionStatus {
  mode: ConnectionMode;
  sseConnected: boolean;
  lastPollOk?: string | null;
  lastError?: string;
  lastErrorCode?: string;
  lastErrorReason?: ConnectionErrorReason | "";
  lastErrorTitle?: string;
  lastErrorHint?: string;
  lastErrorAt?: string | null;
  nextPollAt?: string | null;
}

export interface DashboardSummary {
  queuePending: number;
  queueDownloading: number;
  queueFailed: number;
  downloadedToday: number;
  failedToday: number;
  totalStoredBytes: number;
  bootedAt: string;
}

export interface ServerSummary {
  pendingDownload: number;
  currentlyDownloading: number;
  downloadedToday: number;
  failedToday: number;
  underDistributedSystemWide: number;
  pendingHash: string;
  lastPolledAt: string;
  hasEverPolled: boolean;
}

// LockoutReason is the structured `reason` field from a 401 response.
// These are the only values the lockout page renders UI for; anything
// else degrades to the normal connection banner.
export type LockoutReason = "INVALID_TOKEN" | "DEACTIVATED" | "REVOKED";

export interface LockoutState {
  reason: LockoutReason;
  message: string;
  serverTime: string;
  lockedAt: string;
  monitoolUrl: string;
  collectorId: string;
  tokenWiped: boolean;
}

export interface LockoutCheckResult {
  cleared: boolean;
  state?: LockoutState | null;
}

// AutoStartState mirrors `autostart.State` on the Go side. The
// Settings page renders the registered command + drift flag so the
// operator can see what the OS will launch at next login, and re-link
// (with the Save changes button) if the exe path has moved.
export interface AutoStartState {
  // supported is false on macOS / Linux (Phase-1 scope is Windows).
  // The UI hides the toggle entirely in that case.
  supported: boolean;
  enabled: boolean;
  registeredCommand: string;
  registeredExe: string;
  currentExe: string;
  // drift is true when registeredExe ≠ currentExe — typically after
  // an in-place upgrade. Saving Settings (or toggling autostart off
  // and on) rewrites the registry value with the new exe path.
  drift: boolean;
}

type Bindings = {
  GetSetupStatus(): Promise<SetupStatus>;
  Register(req: RegistrationRequest): Promise<RegistrationResult>;
  ResetRegistration(): Promise<void>;
  GetSettings(): Promise<Settings>;
  UpdateSettings(s: Settings): Promise<void>;
  TestMonitoolURL(url: string): Promise<void>;
  PickFolder(): Promise<string>;
  GetServerOverrides(): Promise<ServerOverride[]>;
  SetServerOverride(o: ServerOverride): Promise<void>;
  ClearServerOverride(serverId: number): Promise<void>;
  GetDashboardSummary(): Promise<DashboardSummary>;
  GetServers(forceRefresh: boolean): Promise<ServerRow[]>;
  GetQueue(): Promise<QueueItem[]>;
  GetHistory(filter: HistoryFilter): Promise<HistoryItem[]>;
  GetConnectionStatus(): Promise<ConnectionStatus>;
  GetServerSummary(): Promise<ServerSummary>;
  ForcePoll(): Promise<void>;
  RefreshServers(): Promise<void>;
  RefreshInventory(): Promise<void>;
  RetryDownload(backupId: string): Promise<void>;
  CancelDownload(backupId: string): Promise<void>;
  RunRetentionNow(): Promise<void>;
  RunReconcileNow(): Promise<void>;
  OpenAppFolder(): Promise<void>;
  OpenDownloadFolder(): Promise<void>;
  OpenInExplorer(path: string): Promise<void>;
  OpenFile(path: string): Promise<void>;
  GetServerBackups(serverId: number, limit: number): Promise<ServerBackupsResult>;
  GetServerPendingBackups(serverId: number): Promise<QueueItem[]>;
  GetLockoutState(): Promise<LockoutState | null>;
  RetryAfterDeactivation(): Promise<LockoutCheckResult>;
  UninstallSelf(): Promise<void>;
  GetAutoStartState(): Promise<AutoStartState>;
  QuitApp(): Promise<void>;
};

declare global {
  interface Window {
    go?: {
      app?: { Bindings?: Bindings };
    };
    runtime?: {
      EventsOn(event: string, cb: (data: unknown) => void): () => void;
      EventsOff(event: string): void;
    };
  }
}

function backend(): Bindings {
  const b = window.go?.app?.Bindings;
  if (!b) {
    throw new Error(
      "Wails bindings not available. Run via `wails dev` or built binary."
    );
  }
  return b;
}

export const api = new Proxy({} as Bindings, {
  get(_t, prop: string) {
    return (...args: unknown[]) => {
      const b = backend() as unknown as Record<string, (...a: unknown[]) => unknown>;
      const fn = b[prop];
      if (typeof fn !== "function") {
        return Promise.reject(new Error(`Unknown binding: ${prop}`));
      }
      return fn.apply(b, args);
    };
  },
});

export function onEvent<T = unknown>(
  topic: string,
  handler: (payload: T) => void
): () => void {
  if (!window.runtime?.EventsOn) {
    return () => {};
  }
  return window.runtime.EventsOn(topic, (data) => handler(data as T));
}
