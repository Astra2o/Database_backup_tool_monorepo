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
  return (
    <ToasterProvider>
      <Shell />
    </ToasterProvider>
  );
}

function Shell() {
  const { status, loading, refresh } = useSetupStatus();
  const {
    state: lockoutState,
    loading: lockoutLoading,
    refresh: refreshLockout,
  } = useLockoutState();
  const { push } = useToast();

  useEffect(() => {
    const off = onEvent<{ level: string; title: string; body?: string }>(
      "notice",
      (n) =>
        push({
          level: (["info", "success", "warning", "error"].includes(n.level)
            ? (n.level as "info" | "success" | "warning" | "error")
            : "info"),
          title: n.title,
          body: n.body,
        })
    );
    return off;
  }, [push]);

  if (loading || lockoutLoading) {
    return (
      <div className="grid min-h-screen place-items-center text-sm text-muted-foreground">
        Loading…
      </div>
    );
  }

  // The lockout page takes precedence over both the onboarding form
  // and the normal dashboard. Until the admin-driven stop is cleared,
  // nothing else mounts — no router, no polling-triggered API calls,
  // no event subscribers besides the lockout state itself. This is
  // also what makes the lockout sticky across PC restarts: the
  // backend bails in app.Startup before starting any service, and the
  // frontend renders this page first.
  if (shouldRenderLockout(lockoutState) && lockoutState) {
    return (
      <LockoutPage
        state={lockoutState}
        onRegisterAgain={() => {
          // ResetRegistration already ran inside the page; just sync
          // the surrounding hooks so the onboarding form mounts.
          Promise.all([refresh(), refreshLockout()]);
        }}
        onCleared={() => {
          // Successful Check status — services have restarted in the
          // backend. Refresh both hooks so the dashboard mounts.
          Promise.all([refresh(), refreshLockout()]);
        }}
      />
    );
  }

  if (!status?.registered) {
    return (
      <Onboarding
        defaultMonitoolUrl={status?.monitoolUrl}
        defaultMachineName={status?.machineName}
        onRegistered={refresh}
      />
    );
  }

  return (
    <HashRouter>
      <div className="flex h-screen overflow-hidden bg-background text-foreground">
        <Sidebar />
        <div className="flex h-screen min-w-0 flex-1 flex-col overflow-hidden">
          <Topbar />
          <ConnectionBanner />
          <main className="min-h-0 flex-1 overflow-y-auto p-6">
            <ErrorBoundary>
              <Routes>
                <Route path="/" element={<DashboardPage />} />
                <Route path="/servers" element={<ServersPage />} />
                <Route path="/queue" element={<QueuePage />} />
                <Route path="/history" element={<HistoryPage />} />
                <Route
                  path="/settings"
                  element={<SettingsPage onResetRegistration={refresh} />}
                />
                <Route path="*" element={<Navigate to="/" replace />} />
              </Routes>
            </ErrorBoundary>
          </main>
        </div>
      </div>
    </HashRouter>
  );
}
