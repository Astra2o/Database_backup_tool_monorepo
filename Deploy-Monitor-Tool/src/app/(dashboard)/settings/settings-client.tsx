"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { updateSettingsAction } from "@/actions/settings";
import { toast } from "sonner";
import {
  Save,
  Bell,
  Mail,
  Clock,
  AlertTriangle,
  HardDrive,
  Settings as SettingsIcon,
  Package,
  MonitorDown,
  Lock,
  Eye,
  EyeOff,
  Copy,
  Check,
  Plus,
  X,
} from "lucide-react";
import { AgentBundleTab } from "./agent-bundle-tab";
import { ConnectorInstallerTab } from "./connector-installer-tab";

interface ZipPasswordHistoryEntry {
  password: string;
  set_at: string;
  set_by_user_id: number | null;
  set_by_name?: string | null;
}

/**
 * Vertical-tab settings page. Single form, single save button — when the
 * admin clicks Save we POST every field across every tab. Server action
 * does the per-key validation and only writes the rows that were sent.
 *
 * Tabs:
 *   1. General           — expiry / email recipients (default open)
 *   2. Backup Schedule   — when/how often jobs run, fan-out window
 *   3. Backup Pipeline   — chunk size, failover, collector cap, temp dir
 *   4. Backup Security   — zip password (current + last-3 history)
 *   5. Backup Alerts     — per-event email gates + daily report digest
 */
export function SettingsClient({
  settings,
  zipPassword,
  zipPasswordHistory,
}: {
  settings: Record<string, string>;
  zipPassword: string | null;
  zipPasswordHistory: ZipPasswordHistoryEntry[];
}) {
  const [loading, setLoading] = useState(false);
  // Controlled so we can suppress the shared "Save Settings" button on
  // the Agent Bundle tab, which uses its own upload endpoint.
  const [activeTab, setActiveTab] = useState<string>("general");

  async function handleSubmit(formData: FormData) {
    setLoading(true);
    const result = await updateSettingsAction(formData);
    setLoading(false);

    if (result.error) {
      toast.error(result.error);
    } else {
      toast.success("Settings updated successfully");
    }
  }

  return (
    <form action={handleSubmit}>
      <Tabs
        value={activeTab}
        onValueChange={(v) => setActiveTab(String(v))}
        orientation="vertical"
        className="gap-6"
      >
        {/*
          Vertical TabsList — 220px-wide left rail. Each trigger is full
          width inside the rail; on small screens the Tabs primitive
          collapses to a horizontal strip via group-data-vertical
          breakpoints, which keeps the page usable on mobile without us
          writing a separate layout.
        */}
        <TabsList
          variant="line"
          className="w-full md:w-[220px] md:shrink-0 self-start"
        >
          <TabsTrigger value="general">
            <SettingsIcon className="h-4 w-4" />
            General
          </TabsTrigger>
          <TabsTrigger value="schedule">
            <Clock className="h-4 w-4" />
            Backup Schedule
          </TabsTrigger>
          <TabsTrigger value="pipeline">
            <HardDrive className="h-4 w-4" />
            Backup Pipeline
          </TabsTrigger>
          <TabsTrigger value="security">
            <Lock className="h-4 w-4" />
            Backup Security
          </TabsTrigger>
          <TabsTrigger value="alerts">
            <AlertTriangle className="h-4 w-4" />
            Backup Alerts
          </TabsTrigger>
          <TabsTrigger value="bundle">
            <Package className="h-4 w-4" />
            Agent Bundle
          </TabsTrigger>
          <TabsTrigger value="connector">
            <MonitorDown className="h-4 w-4" />
            Connector Installer
          </TabsTrigger>
        </TabsList>

        <div className="flex-1 min-w-0 space-y-6">
          <TabsContent value="general" className="space-y-6 mt-0">
            <Card>
              <CardHeader>
                <div className="flex items-center gap-2">
                  <Bell className="h-5 w-5" />
                  <CardTitle>Expiry Notifications</CardTitle>
                </div>
                <CardDescription>
                  Configure when to send expiry warnings. Services will be
                  flagged when they fall within these day thresholds.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="space-y-2">
                  <Label htmlFor="expiry_notification_days">
                    Notification Thresholds (days before expiry)
                  </Label>
                  <Input
                    id="expiry_notification_days"
                    name="expiry_notification_days"
                    defaultValue={settings.expiry_notification_days || "30,15,7"}
                    placeholder="30,15,7"
                  />
                  <p className="text-xs text-muted-foreground">
                    Comma-separated numbers. E.g., &ldquo;30,15,7&rdquo; will
                    notify at 30, 15, and 7 days before expiry.
                  </p>
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <div className="flex items-center gap-2">
                  <Mail className="h-5 w-5" />
                  <CardTitle>Expiry Email Recipients</CardTitle>
                </div>
                <CardDescription>
                  Who receives expiry notification emails. Leave blank to send
                  to all active users.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="space-y-2">
                  <Label htmlFor="notification_email_recipients">
                    Recipients
                  </Label>
                  <Textarea
                    id="notification_email_recipients"
                    name="notification_email_recipients"
                    defaultValue={settings.notification_email_recipients || ""}
                    placeholder="admin@example.com, manager@example.com"
                    rows={3}
                  />
                  <p className="text-xs text-muted-foreground">
                    Comma-separated email addresses. Empty = all active users.
                  </p>
                </div>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="schedule" className="space-y-6 mt-0">
            <Card>
              <CardHeader>
                <div className="flex items-center gap-2">
                  <Clock className="h-5 w-5" />
                  <CardTitle>Daily Backup Schedule</CardTitle>
                </div>
                <CardDescription>
                  When the daily scheduler kicks off, how the broadcast is
                  jittered, and how many simultaneous uploads Monitool will
                  accept back from the fleet.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="grid gap-4 md:grid-cols-2">
                  <div className="space-y-2">
                    <Label htmlFor="backup_schedule_time">
                      Schedule Time (24-hour, server local)
                    </Label>
                    <Input
                      id="backup_schedule_time"
                      name="backup_schedule_time"
                      type="time"
                      defaultValue={settings.backup_schedule_time || "12:00"}
                      required
                    />
                    <p className="text-xs text-muted-foreground">
                      Use <code>00:00</code> for midnight, <code>02:30</code>{" "}
                      for 2:30 AM, etc. Daily run is created once per day at
                      this time.
                    </p>
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="backup_window_minutes">
                      Broadcast Jitter Window (minutes)
                    </Label>
                    <Input
                      id="backup_window_minutes"
                      name="backup_window_minutes"
                      type="number"
                      min={1}
                      defaultValue={settings.backup_window_minutes || "1"}
                      required
                    />
                    <p className="text-xs text-muted-foreground">
                      Phase E — each server&apos;s trigger time is the
                      schedule time + a uniform random jitter in{" "}
                      <code>[0, window)</code>. Set to <code>1</code> for a
                      true parallel broadcast within 60s; raise it only if
                      Monitool&apos;s outbound HTTP worker pool struggles
                      with the burst. Bandwidth throttling lives on the
                      upload side now (next field), not here.
                    </p>
                  </div>
                </div>
                <div className="grid gap-4 md:grid-cols-2">
                  <div className="space-y-2">
                    <Label htmlFor="backup_upload_max_concurrent">
                      Max Concurrent Uploads
                    </Label>
                    <Input
                      id="backup_upload_max_concurrent"
                      name="backup_upload_max_concurrent"
                      type="number"
                      min={1}
                      defaultValue={
                        settings.backup_upload_max_concurrent || "10"
                      }
                      required
                    />
                    <p className="text-xs text-muted-foreground">
                      Sliding-window cap on agents currently uploading their
                      zip to Monitool. As one upload finishes, the next
                      <code> local_ready</code> job in the FIFO queue is
                      permitted automatically. <code>10</code> is a safe
                      default for a 2 GB Monitool instance; lower it if the
                      box is shared.
                    </p>
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="backup_max_concurrent">
                      Max Concurrent Jobs (advisory)
                    </Label>
                    <Input
                      id="backup_max_concurrent"
                      name="backup_max_concurrent"
                      type="number"
                      min={1}
                      defaultValue={settings.backup_max_concurrent || "20"}
                    />
                    <p className="text-xs text-muted-foreground">
                      Legacy advisory counter for total in-flight jobs;
                      kept for reporting. Effective concurrency is now
                      gated by the upload cap above.
                    </p>
                  </div>
                </div>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="pipeline" className="space-y-6 mt-0">
            <Card>
              <CardHeader>
                <div className="flex items-center gap-2">
                  <HardDrive className="h-5 w-5" />
                  <CardTitle>Storage &amp; Pipeline</CardTitle>
                </div>
                <CardDescription>
                  Tunables for the chunk-upload pipeline and collector
                  fail-over behaviour.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="grid gap-4 md:grid-cols-2">
                  <div className="space-y-2">
                    <Label htmlFor="backup_chunk_size_bytes">
                      Chunk Size (bytes)
                    </Label>
                    <Input
                      id="backup_chunk_size_bytes"
                      name="backup_chunk_size_bytes"
                      type="number"
                      min={1024}
                      defaultValue={
                        settings.backup_chunk_size_bytes || "10485760"
                      }
                    />
                    <p className="text-xs text-muted-foreground">
                      Default 10 MiB (10 485 760). Smaller = more retries
                      possible; larger = fewer round-trips.
                    </p>
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="backup_failover_timeout_minutes">
                      Collector Fail-over Timeout (min)
                    </Label>
                    <Input
                      id="backup_failover_timeout_minutes"
                      name="backup_failover_timeout_minutes"
                      type="number"
                      min={1}
                      defaultValue={
                        settings.backup_failover_timeout_minutes || "10"
                      }
                    />
                    <p className="text-xs text-muted-foreground">
                      A backup assigned to a collector is reclaimed after this
                      long without download.
                    </p>
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="backup_collector_offline_threshold_seconds">
                      Collector Offline Threshold (sec)
                    </Label>
                    <Input
                      id="backup_collector_offline_threshold_seconds"
                      name="backup_collector_offline_threshold_seconds"
                      type="number"
                      min={10}
                      defaultValue={
                        settings.backup_collector_offline_threshold_seconds ||
                        "120"
                      }
                    />
                    <p className="text-xs text-muted-foreground">
                      No heartbeat for this long → collector treated as
                      offline.
                    </p>
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="backup_max_collectors">
                      Maximum Collectors Cap
                    </Label>
                    <Input
                      id="backup_max_collectors"
                      name="backup_max_collectors"
                      type="number"
                      min={1}
                      defaultValue={settings.backup_max_collectors || "6"}
                    />
                    <p className="text-xs text-muted-foreground">
                      1 primary + remaining fallbacks. Hard cap on active
                      collectors.
                    </p>
                  </div>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="backup_temp_dir">Temp Directory</Label>
                  <Input
                    id="backup_temp_dir"
                    name="backup_temp_dir"
                    defaultValue={settings.backup_temp_dir || "./storage/temp"}
                  />
                  <p className="text-xs text-muted-foreground">
                    Where chunk uploads land before being merged. Must be
                    writable by the Monitool process.
                  </p>
                </div>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="security" className="space-y-6 mt-0">
            <Card>
              <CardHeader>
                <div className="flex items-center gap-2">
                  <Lock className="h-5 w-5" />
                  <CardTitle>Backup Zip Password</CardTitle>
                </div>
                <CardDescription>
                  Optional password that the agent will use to encrypt every
                  newly-created backup zip. Connectors continue to download
                  the encrypted blob unchanged — only this password can open
                  it locally.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <ZipPasswordField initialValue={zipPassword} />
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>Recent Passwords</CardTitle>
                <CardDescription>
                  The three most-recent values, kept so older zips that
                  were created before the latest change can still be
                  opened. Updating the password rotates the previous one
                  into this list.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                {zipPasswordHistory.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    No previous passwords yet.
                  </p>
                ) : (
                  zipPasswordHistory.map((entry, idx) => (
                    <ZipPasswordHistoryRow
                      key={`${entry.set_at}-${idx}`}
                      entry={entry}
                    />
                  ))
                )}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="alerts" className="space-y-6 mt-0">
            {/*
              Backup Emails — single source of truth for every DB-backup
              notification (per-event failure alerts, daily 5 PM report,
              and the end-of-run completion summary). Promoted to its
              own card at the top of the Alerts tab so it's the first
              thing the admin sees.
            */}
            <Card>
              <CardHeader>
                <div className="flex items-center gap-2">
                  <Mail className="h-5 w-5" />
                  <CardTitle>Backup Emails</CardTitle>
                </div>
                <CardDescription>
                  Admin email addresses that receive every DB-backup
                  notification: job failure alerts, daily reports, and the
                  end-of-run summary. Leave empty to suppress all backup
                  emails.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-2">
                <BackupEmailsField
                  initialValue={settings.backup_alert_recipients || ""}
                />
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <div className="flex items-center gap-2">
                  <AlertTriangle className="h-5 w-5" />
                  <CardTitle>Backup Alerts</CardTitle>
                </div>
                <CardDescription>
                  Per-event email gates and the end-of-day digests.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="grid gap-4 md:grid-cols-2">
                  <BoolField
                    id="backup_alert_on_job_failure"
                    label="Alert on Job Failure"
                    description="Email when a job exhausts dispatch retries."
                    value={settings.backup_alert_on_job_failure ?? "1"}
                  />
                  <BoolField
                    id="backup_alert_on_partial"
                    label="Alert on Partial Backup"
                    description="Email when a backup completes with caveats (some DBs failed)."
                    value={settings.backup_alert_on_partial ?? "1"}
                  />
                  <BoolField
                    id="backup_alert_on_delivery_failure"
                    label="Alert on Delivery Failure"
                    description="Email when no collector could pull the backup file."
                    value={settings.backup_alert_on_delivery_failure ?? "1"}
                  />
                  <BoolField
                    id="backup_send_daily_report"
                    label="Send Report Email When Backups Complete"
                    description="Creates the report and emails the digest as soon as today's scheduled run finishes."
                    value={settings.backup_send_daily_report ?? "1"}
                  />
                  <BoolField
                    id="backup_send_completion_summary"
                    label="Send Completion Summary"
                    description="Auto-fires the moment today's last active job finishes (with a fallback time below if a job is stuck)."
                    value={settings.backup_send_completion_summary ?? "1"}
                  />
                </div>

                <div className="grid gap-4 md:grid-cols-2">
                  <div className="space-y-2">
                    <Label htmlFor="backup_daily_report_time">
                      End-of-Day Report Refresh (24-hour)
                    </Label>
                    <Input
                      id="backup_daily_report_time"
                      name="backup_daily_report_time"
                      type="time"
                      defaultValue={settings.backup_daily_report_time || "23:59"}
                    />
                    <p className="text-xs text-muted-foreground">
                      Refreshes the report table with the full day&apos;s
                      stats (including manual runs). Default 23:59. Does
                      not send email — the digest goes out when backups
                      finish.
                    </p>
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="backup_completion_summary_fallback_time">
                      Completion Summary Fallback Time
                    </Label>
                    <Input
                      id="backup_completion_summary_fallback_time"
                      name="backup_completion_summary_fallback_time"
                      type="time"
                      defaultValue={
                        settings.backup_completion_summary_fallback_time ||
                        "17:30"
                      }
                    />
                    <p className="text-xs text-muted-foreground">
                      If the auto-detect hasn&apos;t fired by this time
                      (e.g. a stuck job is keeping the queue busy), send
                      the summary anyway so the admin still gets the
                      end-of-day numbers.
                    </p>
                  </div>
                </div>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="bundle" className="space-y-6 mt-0">
            {/*
              AgentBundleTab does its own POST via fetch. The file
              input inside it has no `name` attribute so it won't be
              accidentally submitted by the surrounding settings form.
              We still hide the "Save Settings" button below while this
              tab is active to avoid implying it does anything here.
            */}
            <AgentBundleTab />
          </TabsContent>

          <TabsContent value="connector" className="space-y-6 mt-0">
            {/*
              ConnectorInstallerTab also uploads via its own fetch
              call — same reasoning as the Agent Bundle tab. The
              shared Save Settings button below is hidden while this
              tab is active.
            */}
            <ConnectorInstallerTab />
          </TabsContent>

          {activeTab !== "bundle" && activeTab !== "connector" && (
            <div className="pt-2">
              <Button type="submit" disabled={loading}>
                <Save className="mr-2 h-4 w-4" />
                {loading ? "Saving..." : "Save Settings"}
              </Button>
            </div>
          )}
        </div>
      </Tabs>
    </form>
  );
}

function BoolField({
  id,
  label,
  description,
  value,
}: {
  id: string;
  label: string;
  description: string;
  value: string;
}) {
  // Normalise truthy values (DB stores "1"/"0" but legacy rows could be
  // "true"/"false"); render through Select so server action sees a
  // canonical "1" or "0".
  const truthy = value !== "0" && value !== "false";
  // Base UI's <Select.Value> does NOT auto-mirror the matching item's
  // children — it shows the raw value (e.g. "1") unless we supply a
  // render-prop child that maps the value → label. Without this the
  // trigger read "1" / "0" instead of "Enabled" / "Disabled".
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>{label}</Label>
      <Select name={id} defaultValue={truthy ? "1" : "0"}>
        <SelectTrigger className="w-full">
          <SelectValue>
            {(v) => (v === "1" ? "Enabled" : "Disabled")}
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="1">Enabled</SelectItem>
          <SelectItem value="0">Disabled</SelectItem>
        </SelectContent>
      </Select>
      <p className="text-xs text-muted-foreground">{description}</p>
    </div>
  );
}

/**
 * Chip-style editor for `backup_alert_recipients`.
 *
 * Each accepted email becomes a removable pill; the hidden input
 * named `backup_alert_recipients` keeps the canonical comma-separated
 * value so the existing server action / DB column work unchanged.
 *
 * Validation is intentionally lenient (basic `local@domain.tld` shape)
 * — backend already trims / re-parses the list, so this is purely a
 * UX guard against fat-fingered entries.
 */
function BackupEmailsField({ initialValue }: { initialValue: string }) {
  const parseInitial = (raw: string): string[] => {
    return Array.from(
      new Set(
        raw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      )
    );
  };

  const [emails, setEmails] = useState<string[]>(() => parseInitial(initialValue));
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);

  // Lenient pattern — server-side already re-validates / trims. We
  // just want to catch obvious typos before the chip materialises.
  const isValidEmail = (v: string) => /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(v);

  const tryAdd = (raw: string): boolean => {
    const candidate = raw.trim().replace(/,+$/, "");
    if (!candidate) return false;
    if (!isValidEmail(candidate)) {
      setError(`"${candidate}" doesn't look like a valid email`);
      return false;
    }
    if (emails.some((e) => e.toLowerCase() === candidate.toLowerCase())) {
      setError(`"${candidate}" is already in the list`);
      return false;
    }
    setEmails((prev) => [...prev, candidate]);
    setError(null);
    return true;
  };

  const handleDraftChange = (next: string) => {
    setError(null);
    // Comma triggers an add — handy when pasting "a@x.com, b@y.com".
    if (next.includes(",")) {
      const parts = next.split(",");
      const tail = parts.pop() ?? "";
      for (const part of parts) {
        if (part.trim()) tryAdd(part);
      }
      setDraft(tail);
      return;
    }
    setDraft(next);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      if (tryAdd(draft)) setDraft("");
      return;
    }
    if (e.key === "Backspace" && draft === "" && emails.length > 0) {
      // Quick way to fix a fat-fingered last entry.
      setEmails((prev) => prev.slice(0, -1));
    }
  };

  const handleBlur = () => {
    if (draft.trim()) {
      if (tryAdd(draft)) setDraft("");
    }
  };

  const removeAt = (idx: number) => {
    setEmails((prev) => prev.filter((_, i) => i !== idx));
    setError(null);
  };

  return (
    <div className="space-y-2">
      {/*
        Hidden field carries the canonical CSV through the existing
        server-action validator. Keeping the same `name` means the
        backend contract (and downstream `getBackupAlertRecipients()`)
        doesn't change.
      */}
      <input
        type="hidden"
        name="backup_alert_recipients"
        value={emails.join(", ")}
      />

      {emails.length > 0 && (
        <div className="flex flex-wrap gap-1.5 rounded-md border bg-muted/30 p-2">
          {emails.map((email, idx) => (
            <span
              key={`${email}-${idx}`}
              className="inline-flex items-center gap-1.5 rounded-full border border-input bg-background px-2.5 py-1 text-xs font-medium shadow-sm"
            >
              <Mail className="h-3 w-3 text-muted-foreground" />
              <span className="max-w-[240px] truncate">{email}</span>
              <button
                type="button"
                onClick={() => removeAt(idx)}
                className="-mr-1 rounded-full p-0.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                aria-label={`Remove ${email}`}
                title={`Remove ${email}`}
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
        </div>
      )}

      <div className="flex gap-2">
        {/*
          type="text" + inputMode="email" — we run our own validation
          (`tryAdd`) so the field is intentionally NOT a submittable
          input. Using type="email" here would let the browser's
          native HTML5 validator block the surrounding Save Settings
          submit whenever the user has half-typed a draft.
        */}
        <Input
          type="text"
          inputMode="email"
          value={draft}
          onChange={(e) => handleDraftChange(e.target.value)}
          onKeyDown={handleKeyDown}
          onBlur={handleBlur}
          placeholder="admin@example.com"
          autoComplete="off"
        />
        <Button
          type="button"
          variant="outline"
          onClick={() => {
            if (tryAdd(draft)) setDraft("");
          }}
          disabled={!draft.trim()}
        >
          <Plus className="mr-1 h-4 w-4" />
          Add
        </Button>
      </div>

      {error ? (
        <p className="text-xs text-destructive">{error}</p>
      ) : (
        <p className="text-xs text-muted-foreground">
          Press <kbd className="rounded border px-1 text-[10px]">Enter</kbd>{" "}
          or type a comma to add. Empty list = no emails sent (falls back
          to all active admin users).
        </p>
      )}
    </div>
  );
}

/**
 * Editable input for the active backup zip password. We seed the
 * field with the decrypted current value so the admin can see it,
 * tweak it, or copy it without re-typing — the parent server action
 * skips no-op submits so leaving the field unchanged is free.
 */
function ZipPasswordField({ initialValue }: { initialValue: string | null }) {
  const [value, setValue] = useState<string>(initialValue ?? "");
  const [reveal, setReveal] = useState(false);
  const [copied, setCopied] = useState(false);

  async function copyToClipboard() {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      toast.success("Password copied");
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error("Could not copy to clipboard");
    }
  }

  return (
    <div className="space-y-2">
      <Label htmlFor="backup_zip_password">Active Password</Label>
      <div className="flex gap-2">
        <div className="relative flex-1">
          <Input
            id="backup_zip_password"
            name="backup_zip_password"
            type={reveal ? "text" : "password"}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder="Leave blank to disable encryption"
            autoComplete="off"
            className="pr-10"
          />
          <button
            type="button"
            onClick={() => setReveal((v) => !v)}
            className="absolute right-0 top-0 h-full px-3 text-muted-foreground hover:text-foreground"
            aria-label={reveal ? "Hide password" : "Show password"}
          >
            {reveal ? (
              <EyeOff className="h-4 w-4" />
            ) : (
              <Eye className="h-4 w-4" />
            )}
          </button>
        </div>
        <Button
          type="button"
          variant="outline"
          size="icon"
          onClick={copyToClipboard}
          disabled={!value}
          aria-label="Copy password"
          title="Copy password"
        >
          {copied ? (
            <Check className="h-4 w-4" />
          ) : (
            <Copy className="h-4 w-4" />
          )}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        8–128 printable ASCII characters, no spaces. Empty value disables
        zip encryption (legacy behaviour) — the previous password still
        rotates into the history below.
      </p>
    </div>
  );
}

function ZipPasswordHistoryRow({ entry }: { entry: ZipPasswordHistoryEntry }) {
  const [reveal, setReveal] = useState(false);
  const [copied, setCopied] = useState(false);

  async function copyToClipboard() {
    if (!entry.password) return;
    try {
      await navigator.clipboard.writeText(entry.password);
      setCopied(true);
      toast.success("Password copied");
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error("Could not copy to clipboard");
    }
  }

  // The stored timestamp is an ISO string written at rotation time;
  // an empty value means we couldn't recover the original timestamp
  // (e.g. legacy entry) — fall back to a dash rather than rendering
  // "Invalid Date".
  const displayTime =
    entry.set_at && !Number.isNaN(new Date(entry.set_at).getTime())
      ? new Date(entry.set_at).toLocaleString()
      : "—";
  const setBy = entry.set_by_name ?? "Unknown";

  return (
    <div className="flex flex-col gap-2 rounded-md border p-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <code className="rounded bg-muted px-2 py-1 text-sm font-mono">
            {reveal ? entry.password : "•".repeat(Math.min(entry.password.length, 16))}
          </code>
          <button
            type="button"
            onClick={() => setReveal((v) => !v)}
            className="text-muted-foreground hover:text-foreground"
            aria-label={reveal ? "Hide password" : "Show password"}
          >
            {reveal ? (
              <EyeOff className="h-4 w-4" />
            ) : (
              <Eye className="h-4 w-4" />
            )}
          </button>
          <button
            type="button"
            onClick={copyToClipboard}
            className="text-muted-foreground hover:text-foreground"
            aria-label="Copy password"
            title="Copy password"
          >
            {copied ? (
              <Check className="h-4 w-4" />
            ) : (
              <Copy className="h-4 w-4" />
            )}
          </button>
        </div>
        <p className="mt-1 text-xs text-muted-foreground">
          Rotated on {displayTime} by {setBy}
        </p>
      </div>
    </div>
  );
}
