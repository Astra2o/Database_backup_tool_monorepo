import { useEffect, useState } from "react";
import { AlertTriangle, FolderOpen, Globe2, PlugZap, Power, Save, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Card, CardContent, CardDescription, CardHeader, CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { api, type AutoStartState, type Settings } from "@/lib/api";
import { useToast } from "@/components/ui/toaster";

interface Props {
  onResetRegistration: () => void;
}

export function SettingsPage({ onResetRegistration }: Props) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [originalUrl, setOriginalUrl] = useState<string>("");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [confirmQuit, setConfirmQuit] = useState(false);
  const [autoStart, setAutoStart] = useState<AutoStartState | null>(null);
  const { push } = useToast();

  // Reload the OS-recorded autostart state on a small interval so the
  // "registered path" line updates after a Save (the backend writes
  // the registry inside UpdateSettings — there's no event for it).
  const refreshAutoStart = async () => {
    try {
      setAutoStart(await api.GetAutoStartState());
    } catch {
      // Non-fatal — the UI degrades to just showing the toggle.
    }
  };

  useEffect(() => {
    (async () => {
      try {
        const s = await api.GetSettings();
        setSettings(s);
        setOriginalUrl(s.monitoolUrl ?? "");
      } catch (e) {
        push({ level: "error", title: "Could not load settings", body: String((e as Error).message ?? e) });
      }
      refreshAutoStart();
    })();
  }, [push]);

  if (!settings) return <div className="text-sm text-muted-foreground">Loading…</div>;

  const set = <K extends keyof Settings>(k: K, v: Settings[K]) =>
    setSettings((prev) => (prev ? { ...prev, [k]: v } : prev));

  const save = async () => {
    if (!settings) return;
    setSaving(true);
    try {
      await api.UpdateSettings(settings);
      setOriginalUrl(settings.monitoolUrl ?? "");
      push({ level: "success", title: "Settings saved" });
      refreshAutoStart();
    } catch (e) {
      push({ level: "error", title: "Save failed", body: String((e as Error).message ?? e) });
    } finally {
      setSaving(false);
    }
  };

  const quit = async () => {
    setConfirmQuit(false);
    try {
      await api.QuitApp();
    } catch (e) {
      push({ level: "error", title: "Quit failed", body: String((e as Error).message ?? e) });
    }
  };

  const testUrl = async () => {
    if (!settings) return;
    const candidate = (settings.monitoolUrl ?? "").trim();
    if (!candidate) {
      push({ level: "warning", title: "Enter a Monitool URL first" });
      return;
    }
    setTesting(true);
    try {
      await api.TestMonitoolURL(candidate);
      push({
        level: "success",
        title: "Monitool reachable",
        body: "Token accepted. Click Save changes to apply.",
      });
    } catch (e) {
      push({
        level: "error",
        title: "Connection test failed",
        body: String((e as Error).message ?? e),
      });
    } finally {
      setTesting(false);
    }
  };

  const pickFolder = async () => {
    try {
      const dir = await api.PickFolder();
      if (dir) set("downloadPath", dir);
    } catch (e) {
      push({ level: "error", title: "Folder picker failed", body: String((e as Error).message ?? e) });
    }
  };

  const reset = async () => {
    setConfirmReset(false);
    try {
      await api.ResetRegistration();
      onResetRegistration();
    } catch (e) {
      push({ level: "error", title: "Reset failed", body: String((e as Error).message ?? e) });
    }
  };

  return (
    <div className="grid gap-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold">Settings</h2>
          <p className="text-sm text-muted-foreground">
            Tune retention, parallelism, and connection behaviour for this connector.
          </p>
        </div>
        <Button onClick={save} disabled={saving}>
          <Save className="h-4 w-4" /> {saving ? "Saving…" : "Save changes"}
        </Button>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Storage</CardTitle>
          <CardDescription>Where downloaded backups live on this PC.</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4">
          <div className="grid gap-2">
            <Label>Download folder</Label>
            <div className="flex gap-2">
              <Input value={settings.downloadPath} onChange={(e) => set("downloadPath", e.target.value)} />
              <Button variant="outline" onClick={pickFolder}>
                <FolderOpen className="h-4 w-4" /> Browse
              </Button>
            </div>
          </div>
          <Row label="Organise into per-server subfolders" hint="Recommended">
            <Switch
              checked={settings.organiseByServer}
              onCheckedChange={(v) => set("organiseByServer", v)}
            />
          </Row>
          <Row label="Minimum free disk (GB)" hint="Pause downloads if free space drops below this">
            <Input
              type="number" min={0} max={1024} className="w-28"
              value={settings.minFreeDiskGB}
              onChange={(e) => set("minFreeDiskGB", Number(e.target.value))}
            />
          </Row>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Retention</CardTitle>
          <CardDescription>
            Tiered policy: every backup from the last few days, plus weekly Sunday
            snapshots, plus monthly anchors for the past year. Backup dates use
            the actual creation time on the source DB, not the connector's
            download time.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4">
          <Row
            label="Daily retention (days)"
            hint="Keep every backup from the last N days. Per-server overridable on the Servers page."
          >
            <Input
              type="number"
              min={1}
              max={30}
              className="w-28"
              value={settings.defaultRetentionDays}
              onChange={(e) =>
                set("defaultRetentionDays", Number(e.target.value))
              }
            />
          </Row>
          <Row
            label="Weekly retention (Sunday backups)"
            hint="Beyond the daily window, keep one backup per past Sunday. If a Sunday has no backup, the closest Saturday or Monday is kept instead."
          >
            <Select
              value={String(settings.weeklyRetentionCount)}
              onValueChange={(v) => set("weeklyRetentionCount", Number(v))}
            >
              <SelectTrigger className="w-28">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="4">4 weeks</SelectItem>
                <SelectItem value="8">8 weeks</SelectItem>
                <SelectItem value="12">12 weeks</SelectItem>
              </SelectContent>
            </Select>
          </Row>
          <Row
            label="Yearly retention (monthly anchors)"
            hint="Beyond weekly, keep monthly anchor snapshots across the last 12 months. 12 = month-end only; 24 = 15th + month-end; 36 = 10th + 20th + month-end."
          >
            <Select
              value={String(settings.yearlyRetentionSlots)}
              onValueChange={(v) => set("yearlyRetentionSlots", Number(v))}
            >
              <SelectTrigger className="w-44">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="12">12 (month-end)</SelectItem>
                <SelectItem value="24">24 (15th + month-end)</SelectItem>
                <SelectItem value="36">36 (10th, 20th, month-end)</SelectItem>
              </SelectContent>
            </Select>
          </Row>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Downloads</CardTitle>
          <CardDescription>How aggressively the connector pulls work.</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4">
          <Row label="Parallel downloads" hint="1..6 simultaneous backups">
            <Input
              type="number" min={1} max={6} className="w-28"
              value={settings.parallelDownloads}
              onChange={(e) => set("parallelDownloads", Number(e.target.value))}
            />
          </Row>
          <Row label="Max attempts per backup">
            <Input
              type="number" min={1} max={20} className="w-28"
              value={settings.maxAttempts}
              onChange={(e) => set("maxAttempts", Number(e.target.value))}
            />
          </Row>
          <Row label="Verify checksum on restart" hint="Slower boot, catches silent disk corruption">
            <Switch
              checked={settings.verifyChecksumOnReplay}
              onCheckedChange={(v) => set("verifyChecksumOnReplay", v)}
            />
          </Row>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Connection</CardTitle>
          <CardDescription>
            Where this connector reaches Monitool. Saving a new URL only succeeds
            if the connector can authenticate against it with the current token.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4">
          <div className="grid gap-2">
            <Label className="flex items-center gap-1.5">
              <Globe2 className="h-3.5 w-3.5" /> Monitool URL
            </Label>
            <div className="flex gap-2">
              <Input
                type="url"
                placeholder="https://monitool.example.com"
                value={settings.monitoolUrl}
                onChange={(e) => set("monitoolUrl", e.target.value)}
              />
              <Button
                variant="outline"
                onClick={testUrl}
                disabled={testing || !settings.monitoolUrl?.trim()}
              >
                <PlugZap className="h-4 w-4" />
                {testing ? "Testing…" : "Test connection"}
              </Button>
            </div>
            {settings.monitoolUrl !== originalUrl ? (
              <p className="text-xs text-amber-600 dark:text-amber-400">
                Pending change — Save changes will probe this URL first and revert
                if it cannot be reached with the current token.
              </p>
            ) : (
              <p className="text-xs text-muted-foreground">
                Useful when Monitool moves (e.g. a new ngrok tunnel). No re-registration needed.
              </p>
            )}
          </div>
          <Row label="Use SSE (recommended)" hint="Disable on networks that block long-lived HTTP responses">
            <Switch checked={settings.sseEnabled} onCheckedChange={(v) => set("sseEnabled", v)} />
          </Row>
          <Row
            label="Enable background polling"
            hint="SSE-only mode: /poll every 10 min as fallback while SSE delivers backups in real time. Turn on background polling for a faster interval."
          >
            <Switch
              checked={settings.pollingEnabled}
              onCheckedChange={(v) => set("pollingEnabled", v)}
            />
          </Row>
          <Row label="Poll interval (seconds)">
            <Input
              type="number" min={30} max={900} className="w-28"
              value={settings.pollIntervalSeconds}
              onChange={(e) => set("pollIntervalSeconds", Number(e.target.value))}
              disabled={!settings.pollingEnabled}
            />
          </Row>
          <Row label="Pin server certificate (SHA-256 hex)" hint="Optional — for self-signed Monitool installs">
            <Input
              className="w-80 font-mono text-xs"
              placeholder="e3b0c44298fc1c14…"
              value={settings.certPinSha256}
              onChange={(e) => set("certPinSha256", e.target.value.trim())}
            />
          </Row>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">App</CardTitle>
          <CardDescription>Behaviour of the connector itself.</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4">
          <div className="grid gap-2">
            <Row
              label="Start silently with Windows"
              hint="Runs backups in the background at every login. Re-launch the shortcut anytime to open this window."
            >
              <Switch
                checked={settings.autoStartOnLogin}
                onCheckedChange={(v) => set("autoStartOnLogin", v)}
                disabled={autoStart ? !autoStart.supported : false}
              />
            </Row>
            {autoStart && !autoStart.supported && (
              <p className="text-xs text-muted-foreground">
                Autostart is only available on Windows. The toggle has no effect on this OS.
              </p>
            )}
            {autoStart && autoStart.supported && autoStart.enabled && (
              <div className="rounded-md border bg-muted/40 px-3 py-2 text-xs font-mono break-all">
                <div className="text-muted-foreground font-sans mb-0.5">Registered at login:</div>
                {autoStart.registeredCommand}
              </div>
            )}
            {autoStart && autoStart.supported && autoStart.drift && (
              <div className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs">
                <AlertTriangle className="h-3.5 w-3.5 mt-0.5 text-amber-600 dark:text-amber-400 shrink-0" />
                <div>
                  The exe has moved since autostart was registered. Click <span className="font-medium">Save changes</span>{" "}
                  to re-link it to the current location:
                  <div className="mt-1 font-mono break-all">{autoStart.currentExe}</div>
                </div>
              </div>
            )}
          </div>
          <Row label="Desktop notifications">
            <Switch
              checked={settings.notificationsEnabled}
              onCheckedChange={(v) => set("notificationsEnabled", v)}
            />
          </Row>
          <Row label="Debug logging" hint="Verbose log file; restart app to apply">
            <Switch checked={settings.debugLogging} onCheckedChange={(v) => set("debugLogging", v)} />
          </Row>
          <div className="border-t pt-4 mt-2">
            <Row
              label="Quit collector"
              hint="Stops background backups until you launch again or Windows logs in with autostart on. Closing the window only hides the app in the tray (^); left-click the icon to reopen."
            >
              <Button variant="outline" onClick={() => setConfirmQuit(true)}>
                <Power className="h-4 w-4" /> Quit
              </Button>
            </Row>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Danger zone</CardTitle>
          <CardDescription>Re-register this connector against a different Monitool.</CardDescription>
        </CardHeader>
        <CardContent>
          <Button variant="destructive" onClick={() => setConfirmReset(true)}>
            <Trash2 className="h-4 w-4" /> Reset registration
          </Button>
        </CardContent>
      </Card>

      <Dialog open={confirmReset} onOpenChange={setConfirmReset}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Reset registration?</DialogTitle>
            <DialogDescription>
              This clears your stored token and stops all background services. You will need a fresh activation key to
              re-register.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmReset(false)}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={reset}>
              Reset
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={confirmQuit} onOpenChange={setConfirmQuit}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Quit collector?</DialogTitle>
            <DialogDescription>
              Background downloads and the retention sweep will stop until you launch the collector again. If autostart is
              enabled, the connector will start automatically at your next Windows login.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmQuit(false)}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={quit}>
              Quit now
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function Row({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-4">
      <div>
        <div className="text-sm font-medium">{label}</div>
        {hint && <div className="text-xs text-muted-foreground">{hint}</div>}
      </div>
      <div>{children}</div>
    </div>
  );
}
