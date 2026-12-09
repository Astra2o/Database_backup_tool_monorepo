import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { useEffect, useState } from "react";
import { AlertTriangle, FolderOpen, Globe2, PlugZap, Power, Save, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle, } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue, } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, } from "@/components/ui/dialog";
import { api } from "@/lib/api";
import { useToast } from "@/components/ui/toaster";
export function SettingsPage({ onResetRegistration }) {
    const [settings, setSettings] = useState(null);
    const [originalUrl, setOriginalUrl] = useState("");
    const [saving, setSaving] = useState(false);
    const [testing, setTesting] = useState(false);
    const [confirmReset, setConfirmReset] = useState(false);
    const [confirmQuit, setConfirmQuit] = useState(false);
    const [autoStart, setAutoStart] = useState(null);
    const { push } = useToast();
    // Reload the OS-recorded autostart state on a small interval so the
    // "registered path" line updates after a Save (the backend writes
    // the registry inside UpdateSettings — there's no event for it).
    const refreshAutoStart = async () => {
        try {
            setAutoStart(await api.GetAutoStartState());
        }
        catch {
            // Non-fatal — the UI degrades to just showing the toggle.
        }
    };
    useEffect(() => {
        (async () => {
            try {
                const s = await api.GetSettings();
                setSettings(s);
                setOriginalUrl(s.monitoolUrl ?? "");
            }
            catch (e) {
                push({ level: "error", title: "Could not load settings", body: String(e.message ?? e) });
            }
            refreshAutoStart();
        })();
    }, [push]);
    if (!settings)
        return _jsx("div", { className: "text-sm text-muted-foreground", children: "Loading\u2026" });
    const set = (k, v) => setSettings((prev) => (prev ? { ...prev, [k]: v } : prev));
    const save = async () => {
        if (!settings)
            return;
        setSaving(true);
        try {
            await api.UpdateSettings(settings);
            setOriginalUrl(settings.monitoolUrl ?? "");
            push({ level: "success", title: "Settings saved" });
            refreshAutoStart();
        }
        catch (e) {
            push({ level: "error", title: "Save failed", body: String(e.message ?? e) });
        }
        finally {
            setSaving(false);
        }
    };
    const quit = async () => {
        setConfirmQuit(false);
        try {
            await api.QuitApp();
        }
        catch (e) {
            push({ level: "error", title: "Quit failed", body: String(e.message ?? e) });
        }
    };
    const testUrl = async () => {
        if (!settings)
            return;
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
        }
        catch (e) {
            push({
                level: "error",
                title: "Connection test failed",
                body: String(e.message ?? e),
            });
        }
        finally {
            setTesting(false);
        }
    };
    const pickFolder = async () => {
        try {
            const dir = await api.PickFolder();
            if (dir)
                set("downloadPath", dir);
        }
        catch (e) {
            push({ level: "error", title: "Folder picker failed", body: String(e.message ?? e) });
        }
    };
    const reset = async () => {
        setConfirmReset(false);
        try {
            await api.ResetRegistration();
            onResetRegistration();
        }
        catch (e) {
            push({ level: "error", title: "Reset failed", body: String(e.message ?? e) });
        }
    };
    return (_jsxs("div", { className: "grid gap-6", children: [_jsxs("div", { className: "flex items-start justify-between gap-4", children: [_jsxs("div", { children: [_jsx("h2", { className: "text-xl font-semibold", children: "Settings" }), _jsx("p", { className: "text-sm text-muted-foreground", children: "Tune retention, parallelism, and connection behaviour for this connector." })] }), _jsxs(Button, { onClick: save, disabled: saving, children: [_jsx(Save, { className: "h-4 w-4" }), " ", saving ? "Saving…" : "Save changes"] })] }), _jsxs(Card, { children: [_jsxs(CardHeader, { children: [_jsx(CardTitle, { className: "text-base", children: "Storage" }), _jsx(CardDescription, { children: "Where downloaded backups live on this PC." })] }), _jsxs(CardContent, { className: "grid gap-4", children: [_jsxs("div", { className: "grid gap-2", children: [_jsx(Label, { children: "Download folder" }), _jsxs("div", { className: "flex gap-2", children: [_jsx(Input, { value: settings.downloadPath, onChange: (e) => set("downloadPath", e.target.value) }), _jsxs(Button, { variant: "outline", onClick: pickFolder, children: [_jsx(FolderOpen, { className: "h-4 w-4" }), " Browse"] })] })] }), _jsx(Row, { label: "Organise into per-server subfolders", hint: "Recommended", children: _jsx(Switch, { checked: settings.organiseByServer, onCheckedChange: (v) => set("organiseByServer", v) }) }), _jsx(Row, { label: "Minimum free disk (GB)", hint: "Pause downloads if free space drops below this", children: _jsx(Input, { type: "number", min: 0, max: 1024, className: "w-28", value: settings.minFreeDiskGB, onChange: (e) => set("minFreeDiskGB", Number(e.target.value)) }) })] })] }), _jsxs(Card, { children: [_jsxs(CardHeader, { children: [_jsx(CardTitle, { className: "text-base", children: "Retention" }), _jsx(CardDescription, { children: "Tiered policy: every backup from the last few days, plus weekly Sunday snapshots, plus monthly anchors for the past year. Backup dates use the actual creation time on the source DB, not the connector's download time." })] }), _jsxs(CardContent, { className: "grid gap-4", children: [_jsx(Row, { label: "Daily retention (days)", hint: "Keep every backup from the last N days. Per-server overridable on the Servers page.", children: _jsx(Input, { type: "number", min: 1, max: 30, className: "w-28", value: settings.defaultRetentionDays, onChange: (e) => set("defaultRetentionDays", Number(e.target.value)) }) }), _jsx(Row, { label: "Weekly retention (Sunday backups)", hint: "Beyond the daily window, keep one backup per past Sunday. If a Sunday has no backup, the closest Saturday or Monday is kept instead.", children: _jsxs(Select, { value: String(settings.weeklyRetentionCount), onValueChange: (v) => set("weeklyRetentionCount", Number(v)), children: [_jsx(SelectTrigger, { className: "w-28", children: _jsx(SelectValue, {}) }), _jsxs(SelectContent, { children: [_jsx(SelectItem, { value: "4", children: "4 weeks" }), _jsx(SelectItem, { value: "8", children: "8 weeks" }), _jsx(SelectItem, { value: "12", children: "12 weeks" })] })] }) }), _jsx(Row, { label: "Yearly retention (monthly anchors)", hint: "Beyond weekly, keep monthly anchor snapshots across the last 12 months. 12 = month-end only; 24 = 15th + month-end; 36 = 10th + 20th + month-end.", children: _jsxs(Select, { value: String(settings.yearlyRetentionSlots), onValueChange: (v) => set("yearlyRetentionSlots", Number(v)), children: [_jsx(SelectTrigger, { className: "w-44", children: _jsx(SelectValue, {}) }), _jsxs(SelectContent, { children: [_jsx(SelectItem, { value: "12", children: "12 (month-end)" }), _jsx(SelectItem, { value: "24", children: "24 (15th + month-end)" }), _jsx(SelectItem, { value: "36", children: "36 (10th, 20th, month-end)" })] })] }) })] })] }), _jsxs(Card, { children: [_jsxs(CardHeader, { children: [_jsx(CardTitle, { className: "text-base", children: "Downloads" }), _jsx(CardDescription, { children: "How aggressively the connector pulls work." })] }), _jsxs(CardContent, { className: "grid gap-4", children: [_jsx(Row, { label: "Parallel downloads", hint: "1..6 simultaneous backups", children: _jsx(Input, { type: "number", min: 1, max: 6, className: "w-28", value: settings.parallelDownloads, onChange: (e) => set("parallelDownloads", Number(e.target.value)) }) }), _jsx(Row, { label: "Max attempts per backup", children: _jsx(Input, { type: "number", min: 1, max: 20, className: "w-28", value: settings.maxAttempts, onChange: (e) => set("maxAttempts", Number(e.target.value)) }) }), _jsx(Row, { label: "Verify checksum on restart", hint: "Slower boot, catches silent disk corruption", children: _jsx(Switch, { checked: settings.verifyChecksumOnReplay, onCheckedChange: (v) => set("verifyChecksumOnReplay", v) }) })] })] }), _jsxs(Card, { children: [_jsxs(CardHeader, { children: [_jsx(CardTitle, { className: "text-base", children: "Connection" }), _jsx(CardDescription, { children: "Where this connector reaches Monitool. Saving a new URL only succeeds if the connector can authenticate against it with the current token." })] }), _jsxs(CardContent, { className: "grid gap-4", children: [_jsxs("div", { className: "grid gap-2", children: [_jsxs(Label, { className: "flex items-center gap-1.5", children: [_jsx(Globe2, { className: "h-3.5 w-3.5" }), " Monitool URL"] }), _jsxs("div", { className: "flex gap-2", children: [_jsx(Input, { type: "url", placeholder: "https://monitool.example.com", value: settings.monitoolUrl, onChange: (e) => set("monitoolUrl", e.target.value) }), _jsxs(Button, { variant: "outline", onClick: testUrl, disabled: testing || !settings.monitoolUrl?.trim(), children: [_jsx(PlugZap, { className: "h-4 w-4" }), testing ? "Testing…" : "Test connection"] })] }), settings.monitoolUrl !== originalUrl ? (_jsx("p", { className: "text-xs text-amber-600 dark:text-amber-400", children: "Pending change \u2014 Save changes will probe this URL first and revert if it cannot be reached with the current token." })) : (_jsx("p", { className: "text-xs text-muted-foreground", children: "Useful when Monitool moves (e.g. a new ngrok tunnel). No re-registration needed." }))] }), _jsx(Row, { label: "Use SSE (recommended)", hint: "Disable on networks that block long-lived HTTP responses", children: _jsx(Switch, { checked: settings.sseEnabled, onCheckedChange: (v) => set("sseEnabled", v) }) }), _jsx(Row, { label: "Enable background polling", hint: "SSE-only mode: /poll every 10 min as fallback while SSE delivers backups in real time. Turn on background polling for a faster interval.", children: _jsx(Switch, { checked: settings.pollingEnabled, onCheckedChange: (v) => set("pollingEnabled", v) }) }), _jsx(Row, { label: "Poll interval (seconds)", children: _jsx(Input, { type: "number", min: 30, max: 900, className: "w-28", value: settings.pollIntervalSeconds, onChange: (e) => set("pollIntervalSeconds", Number(e.target.value)), disabled: !settings.pollingEnabled }) }), _jsx(Row, { label: "Pin server certificate (SHA-256 hex)", hint: "Optional \u2014 for self-signed Monitool installs", children: _jsx(Input, { className: "w-80 font-mono text-xs", placeholder: "e3b0c44298fc1c14\u2026", value: settings.certPinSha256, onChange: (e) => set("certPinSha256", e.target.value.trim()) }) })] })] }), _jsxs(Card, { children: [_jsxs(CardHeader, { children: [_jsx(CardTitle, { className: "text-base", children: "App" }), _jsx(CardDescription, { children: "Behaviour of the connector itself." })] }), _jsxs(CardContent, { className: "grid gap-4", children: [_jsxs("div", { className: "grid gap-2", children: [_jsx(Row, { label: "Start silently with Windows", hint: "Runs backups in the background at every login. Re-launch the shortcut anytime to open this window.", children: _jsx(Switch, { checked: settings.autoStartOnLogin, onCheckedChange: (v) => set("autoStartOnLogin", v), disabled: autoStart ? !autoStart.supported : false }) }), autoStart && !autoStart.supported && (_jsx("p", { className: "text-xs text-muted-foreground", children: "Autostart is only available on Windows. The toggle has no effect on this OS." })), autoStart && autoStart.supported && autoStart.enabled && (_jsxs("div", { className: "rounded-md border bg-muted/40 px-3 py-2 text-xs font-mono break-all", children: [_jsx("div", { className: "text-muted-foreground font-sans mb-0.5", children: "Registered at login:" }), autoStart.registeredCommand] })), autoStart && autoStart.supported && autoStart.drift && (_jsxs("div", { className: "flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs", children: [_jsx(AlertTriangle, { className: "h-3.5 w-3.5 mt-0.5 text-amber-600 dark:text-amber-400 shrink-0" }), _jsxs("div", { children: ["The exe has moved since autostart was registered. Click ", _jsx("span", { className: "font-medium", children: "Save changes" }), " ", "to re-link it to the current location:", _jsx("div", { className: "mt-1 font-mono break-all", children: autoStart.currentExe })] })] }))] }), _jsx(Row, { label: "Desktop notifications", children: _jsx(Switch, { checked: settings.notificationsEnabled, onCheckedChange: (v) => set("notificationsEnabled", v) }) }), _jsx(Row, { label: "Debug logging", hint: "Verbose log file; restart app to apply", children: _jsx(Switch, { checked: settings.debugLogging, onCheckedChange: (v) => set("debugLogging", v) }) }), _jsx("div", { className: "border-t pt-4 mt-2", children: _jsx(Row, { label: "Quit collector", hint: "Stops background backups until you launch again or Windows logs in with autostart on. Closing the window only hides the app in the tray (^); left-click the icon to reopen.", children: _jsxs(Button, { variant: "outline", onClick: () => setConfirmQuit(true), children: [_jsx(Power, { className: "h-4 w-4" }), " Quit"] }) }) })] })] }), _jsxs(Card, { children: [_jsxs(CardHeader, { children: [_jsx(CardTitle, { className: "text-base", children: "Danger zone" }), _jsx(CardDescription, { children: "Re-register this connector against a different Monitool." })] }), _jsx(CardContent, { children: _jsxs(Button, { variant: "destructive", onClick: () => setConfirmReset(true), children: [_jsx(Trash2, { className: "h-4 w-4" }), " Reset registration"] }) })] }), _jsx(Dialog, { open: confirmReset, onOpenChange: setConfirmReset, children: _jsxs(DialogContent, { children: [_jsxs(DialogHeader, { children: [_jsx(DialogTitle, { children: "Reset registration?" }), _jsx(DialogDescription, { children: "This clears your stored token and stops all background services. You will need a fresh activation key to re-register." })] }), _jsxs(DialogFooter, { children: [_jsx(Button, { variant: "outline", onClick: () => setConfirmReset(false), children: "Cancel" }), _jsx(Button, { variant: "destructive", onClick: reset, children: "Reset" })] })] }) }), _jsx(Dialog, { open: confirmQuit, onOpenChange: setConfirmQuit, children: _jsxs(DialogContent, { children: [_jsxs(DialogHeader, { children: [_jsx(DialogTitle, { children: "Quit collector?" }), _jsx(DialogDescription, { children: "Background downloads and the retention sweep will stop until you launch the collector again. If autostart is enabled, the connector will start automatically at your next Windows login." })] }), _jsxs(DialogFooter, { children: [_jsx(Button, { variant: "outline", onClick: () => setConfirmQuit(false), children: "Cancel" }), _jsx(Button, { variant: "destructive", onClick: quit, children: "Quit now" })] })] }) })] }));
}
function Row({ label, hint, children, }) {
    return (_jsxs("div", { className: "flex items-center justify-between gap-4", children: [_jsxs("div", { children: [_jsx("div", { className: "text-sm font-medium", children: label }), hint && _jsx("div", { className: "text-xs text-muted-foreground", children: hint })] }), _jsx("div", { children: children })] }));
}
