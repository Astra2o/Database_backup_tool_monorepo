import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { useEffect } from "react";
import { HashRouter, Navigate, Route, Routes } from "react-router-dom";
import { Sidebar } from "@/components/layout/sidebar";
import { Topbar } from "@/components/layout/topbar";
import { ToasterProvider, useToast } from "@/components/ui/toaster";
import { ErrorBoundary } from "@/components/error-boundary";
import { ConnectionBanner } from "@/components/connection-banner";
import { DashboardPage } from "@/pages/dashboard";
import { ServersPage } from "@/pages/servers";
import { QueuePage } from "@/pages/queue";
import { HistoryPage } from "@/pages/history";
import { SettingsPage } from "@/pages/settings";
import { Onboarding } from "@/pages/onboarding";
import { LockoutPage, shouldRenderLockout } from "@/pages/lockout";
import { useSetupStatus } from "@/hooks/use-setup-status";
import { useLockoutState } from "@/hooks/use-lockout-state";
import { onEvent } from "@/lib/api";
export default function App() {
    return (_jsx(ToasterProvider, { children: _jsx(Shell, {}) }));
}
function Shell() {
    const { status, loading, refresh } = useSetupStatus();
    const { state: lockoutState, loading: lockoutLoading, refresh: refreshLockout, } = useLockoutState();
    const { push } = useToast();
    useEffect(() => {
        const off = onEvent("notice", (n) => push({
            level: (["info", "success", "warning", "error"].includes(n.level)
                ? n.level
                : "info"),
            title: n.title,
            body: n.body,
        }));
        return off;
    }, [push]);
    if (loading || lockoutLoading) {
        return (_jsx("div", { className: "grid min-h-screen place-items-center text-sm text-muted-foreground", children: "Loading\u2026" }));
    }
    // The lockout page takes precedence over both the onboarding form
    // and the normal dashboard. Until the admin-driven stop is cleared,
    // nothing else mounts — no router, no polling-triggered API calls,
    // no event subscribers besides the lockout state itself. This is
    // also what makes the lockout sticky across PC restarts: the
    // backend bails in app.Startup before starting any service, and the
    // frontend renders this page first.
    if (shouldRenderLockout(lockoutState) && lockoutState) {
        return (_jsx(LockoutPage, { state: lockoutState, onRegisterAgain: () => {
                // ResetRegistration already ran inside the page; just sync
                // the surrounding hooks so the onboarding form mounts.
                Promise.all([refresh(), refreshLockout()]);
            }, onCleared: () => {
                // Successful Check status — services have restarted in the
                // backend. Refresh both hooks so the dashboard mounts.
                Promise.all([refresh(), refreshLockout()]);
            } }));
    }
    if (!status?.registered) {
        return (_jsx(Onboarding, { defaultMonitoolUrl: status?.monitoolUrl, defaultMachineName: status?.machineName, onRegistered: refresh }));
    }
    return (_jsx(HashRouter, { children: _jsxs("div", { className: "flex h-screen overflow-hidden bg-background text-foreground", children: [_jsx(Sidebar, {}), _jsxs("div", { className: "flex h-screen min-w-0 flex-1 flex-col overflow-hidden", children: [_jsx(Topbar, {}), _jsx(ConnectionBanner, {}), _jsx("main", { className: "min-h-0 flex-1 overflow-y-auto p-6", children: _jsx(ErrorBoundary, { children: _jsxs(Routes, { children: [_jsx(Route, { path: "/", element: _jsx(DashboardPage, {}) }), _jsx(Route, { path: "/servers", element: _jsx(ServersPage, {}) }), _jsx(Route, { path: "/queue", element: _jsx(QueuePage, {}) }), _jsx(Route, { path: "/history", element: _jsx(HistoryPage, {}) }), _jsx(Route, { path: "/settings", element: _jsx(SettingsPage, { onResetRegistration: refresh }) }), _jsx(Route, { path: "*", element: _jsx(Navigate, { to: "/", replace: true }) })] }) }) })] })] }) }));
}
