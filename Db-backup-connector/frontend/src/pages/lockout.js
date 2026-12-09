import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { useMemo, useState } from "react";
import { AlertOctagon, KeyRound, PauseOctagon, RefreshCcw, ShieldOff, Trash2, Globe2, Clock, } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle, } from "@/components/ui/card";
import { api } from "@/lib/api";
import { useToast } from "@/components/ui/toaster";
const PRESENTATION = {
    DEACTIVATED: {
        icon: PauseOctagon,
        accent: "text-amber-300",
        ring: "ring-amber-500/30 bg-amber-500/10",
        badge: "bg-amber-500/15 text-amber-200 border border-amber-500/40",
        title: "Paused by administrator",
        defaultMessage: "This collector has been deactivated by an administrator. Ask the admin to reactivate it, then click Check status.",
        primary: { label: "Check status", kind: "retry" },
    },
    INVALID_TOKEN: {
        icon: KeyRound,
        accent: "text-fuchsia-300",
        ring: "ring-fuchsia-500/30 bg-fuchsia-500/10",
        badge: "bg-fuchsia-500/15 text-fuchsia-200 border border-fuchsia-500/40",
        title: "Authentication failed",
        defaultMessage: "Monitool rejected this collector's token. The local credentials have been wiped — re-register this connector with a fresh activation key to continue.",
        primary: { label: "Register again", kind: "register" },
        secondary: { label: "Uninstall", kind: "uninstall" },
    },
    REVOKED: {
        icon: ShieldOff,
        accent: "text-red-300",
        ring: "ring-red-500/30 bg-red-500/10",
        badge: "bg-red-500/15 text-red-200 border border-red-500/40",
        title: "Removed by administrator",
        defaultMessage: "This collector was removed in Monitool. To start using this PC again, request a new activation key and re-register, or uninstall the connector.",
        primary: { label: "Register again", kind: "register" },
        secondary: { label: "Uninstall", kind: "uninstall" },
    },
};
// LockoutPage is the full-screen takeover that replaces the entire app
// chrome (sidebar, topbar, banner) whenever the server has put the
// connector into an admin-driven stop state. While this is mounted no
// background work runs — the backend has stopped every loop and will
// not auto-start on the next PC boot until the lockout is cleared.
export function LockoutPage({ state, onRegisterAgain, onCleared }) {
    const { push } = useToast();
    const [busy, setBusy] = useState("");
    const [lastCheck, setLastCheck] = useState("");
    const meta = useMemo(() => PRESENTATION[state.reason] ?? PRESENTATION.DEACTIVATED, [state.reason]);
    const Icon = meta.icon;
    const handleRetry = async () => {
        setBusy("retry");
        try {
            const res = await api.RetryAfterDeactivation();
            if (res.cleared) {
                push({
                    level: "success",
                    title: "Reactivated",
                    body: "Services are starting again.",
                });
                onCleared();
                return;
            }
            setLastCheck(new Date().toLocaleTimeString());
            push({
                level: "warning",
                title: "Still locked",
                body: res.state?.message ||
                    "Admin has not reactivated this collector yet. Try again in a moment.",
            });
        }
        catch (err) {
            setLastCheck(new Date().toLocaleTimeString());
            push({
                level: "error",
                title: "Check failed",
                body: String(err.message ?? err),
            });
        }
        finally {
            setBusy("");
        }
    };
    const handleRegister = async () => {
        setBusy("register");
        try {
            // ResetRegistration already clears the lockout marker. After it
            // returns the parent re-fetches setup status and lands on the
            // onboarding form.
            await api.ResetRegistration();
            onRegisterAgain();
        }
        catch (err) {
            push({
                level: "error",
                title: "Could not start re-registration",
                body: String(err.message ?? err),
            });
        }
        finally {
            setBusy("");
        }
    };
    const handleUninstall = async () => {
        const ok = window.confirm("This will wipe credentials, the local backup index, and quit the app. " +
            "You can then uninstall it from Windows Apps & features. Continue?");
        if (!ok)
            return;
        setBusy("uninstall");
        try {
            await api.UninstallSelf();
            // The backend quits the Wails window ~200 ms later.
        }
        catch (err) {
            setBusy("");
            push({
                level: "error",
                title: "Uninstall failed",
                body: String(err.message ?? err),
            });
        }
    };
    const invokers = {
        register: handleRegister,
        retry: handleRetry,
        uninstall: handleUninstall,
    };
    const lockedAtLabel = state.lockedAt
        ? new Date(state.lockedAt).toLocaleString()
        : "—";
    const serverTimeLabel = state.serverTime
        ? new Date(state.serverTime).toLocaleString()
        : "—";
    return (_jsx("div", { className: "grid min-h-screen place-items-center bg-background p-6", children: _jsxs("div", { className: "w-full max-w-2xl", children: [_jsxs(Card, { className: `overflow-hidden border-0 shadow-xl ring-1 ${meta.ring}`, children: [_jsx(CardHeader, { className: "gap-4", children: _jsxs("div", { className: "flex items-center gap-4", children: [_jsx("div", { className: `grid h-14 w-14 place-items-center rounded-xl bg-background/40 ${meta.accent}`, children: _jsx(Icon, { className: "h-7 w-7" }) }), _jsxs("div", { className: "min-w-0 flex-1", children: [_jsxs("div", { className: "flex flex-wrap items-center gap-2", children: [_jsx(CardTitle, { className: "text-xl", children: meta.title }), _jsx("span", { className: `rounded-full px-2 py-0.5 font-mono text-[10px] uppercase tracking-wide ${meta.badge}`, children: state.reason })] }), _jsx(CardDescription, { className: "mt-1", children: "Services are stopped. No polling, no SSE, no downloads will run until this is resolved." })] })] }) }), _jsxs(CardContent, { className: "space-y-5", children: [_jsx("p", { className: "text-sm leading-relaxed text-foreground/90", children: state.message?.trim() || meta.defaultMessage }), _jsxs("dl", { className: "grid gap-2 rounded-lg border border-border/60 bg-background/40 p-4 text-xs sm:grid-cols-2", children: [_jsx(Row, { icon: _jsx(Globe2, { className: "h-3.5 w-3.5" }), label: "Monitool", value: state.monitoolUrl || "—" }), _jsx(Row, { icon: _jsx(AlertOctagon, { className: "h-3.5 w-3.5" }), label: "Collector", value: state.collectorId
                                                ? state.collectorId.slice(0, 8) + "…"
                                                : "—", title: state.collectorId }), _jsx(Row, { icon: _jsx(Clock, { className: "h-3.5 w-3.5" }), label: "Locked at", value: lockedAtLabel }), _jsx(Row, { icon: _jsx(Clock, { className: "h-3.5 w-3.5" }), label: "Server time", value: serverTimeLabel }), lastCheck && (_jsx(Row, { icon: _jsx(RefreshCcw, { className: "h-3.5 w-3.5" }), label: "Last check", value: lastCheck }))] }), state.reason === "DEACTIVATED" && (_jsxs("p", { className: "rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs text-amber-200/80", children: ["Tip: ask the admin to flip this collector back to ", _jsx("em", { children: "active" }), " ", "in Monitool, then click Check status. Your local files and history are kept."] })), (state.reason === "REVOKED" ||
                                    state.reason === "INVALID_TOKEN") &&
                                    state.tokenWiped && (_jsx("p", { className: "rounded-md border border-red-500/30 bg-red-500/5 px-3 py-2 text-xs text-red-200/80", children: "Local credentials have been wiped. Already-downloaded backup files are kept on disk \u2014 only the connector's auth was removed." }))] }), _jsxs(CardFooter, { className: "flex flex-wrap items-center justify-end gap-2 border-t border-border/40 bg-background/30 p-4", children: [meta.secondary && (_jsxs(Button, { variant: "outline", disabled: busy !== "", onClick: invokers[meta.secondary.kind], children: [meta.secondary.kind === "uninstall" && (_jsx(Trash2, { className: "h-3.5 w-3.5" })), busy === meta.secondary.kind
                                            ? "Working…"
                                            : meta.secondary.label] })), _jsxs(Button, { variant: "default", disabled: busy !== "", onClick: invokers[meta.primary.kind], children: [meta.primary.kind === "retry" && (_jsx(RefreshCcw, { className: `h-3.5 w-3.5 ${busy === "retry" ? "animate-spin" : ""}` })), meta.primary.kind === "register" && (_jsx(KeyRound, { className: "h-3.5 w-3.5" })), busy === meta.primary.kind
                                            ? meta.primary.kind === "retry"
                                                ? "Checking…"
                                                : "Working…"
                                            : meta.primary.label] })] })] }), _jsx("p", { className: "mt-6 text-center text-xs text-muted-foreground", children: "This screen will keep showing every time you open the app until the lockout is cleared \u2014 even if you restart your PC. Background services will not auto-start." })] }) }));
}
function Row({ icon, label, value, title, }) {
    return (_jsxs("div", { className: "flex items-start gap-2", children: [_jsx("span", { className: "mt-0.5 text-muted-foreground", children: icon }), _jsxs("div", { className: "min-w-0", children: [_jsx("div", { className: "text-[10px] uppercase tracking-wide text-muted-foreground", children: label }), _jsx("div", { className: "truncate text-foreground/90", title: title ?? value, children: value })] })] }));
}
// shouldRenderLockout is the App-shell guard: render the lockout page
// only when there is a state and the reason is one we ship UI for.
export function shouldRenderLockout(state) {
    return !!state && !!PRESENTATION[state.reason];
}
