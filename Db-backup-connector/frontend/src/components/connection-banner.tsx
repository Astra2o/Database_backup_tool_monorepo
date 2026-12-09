import { useState } from "react";
import {
  AlertTriangle,
  PlugZap,
  RefreshCcw,
  ShieldAlert,
  ServerCrash,
  Wifi,
  WifiOff,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { useConnection } from "@/hooks/use-connection";
import { api, type ConnectionErrorReason } from "@/lib/api";
import { useToast } from "@/components/ui/toaster";

interface ReasonMeta {
  icon: React.ComponentType<{ className?: string }>;
  accent: string; // text + border colour
  bg: string;
}

const REASON_META: Record<ConnectionErrorReason, ReasonMeta> = {
  proxy_offline: {
    icon: PlugZap,
    accent: "text-amber-300 border-amber-500/40",
    bg: "bg-amber-500/10",
  },
  network: {
    icon: WifiOff,
    accent: "text-red-300 border-red-500/40",
    bg: "bg-red-500/10",
  },
  auth: {
    icon: ShieldAlert,
    accent: "text-fuchsia-300 border-fuchsia-500/40",
    bg: "bg-fuchsia-500/10",
  },
  server: {
    icon: ServerCrash,
    accent: "text-orange-300 border-orange-500/40",
    bg: "bg-orange-500/10",
  },
  client: {
    icon: AlertTriangle,
    accent: "text-amber-300 border-amber-500/40",
    bg: "bg-amber-500/10",
  },
  unknown: {
    icon: AlertTriangle,
    accent: "text-amber-300 border-amber-500/40",
    bg: "bg-amber-500/10",
  },
};

// ConnectionBanner shows a non-dismissable (until recovered) banner
// whenever the connector cannot reach Monitool. It surfaces the
// structured failure code (e.g. ERR_NGROK_3200), a friendly title, and
// a one-line hint so the operator can troubleshoot without opening
// the logs.
export function ConnectionBanner() {
  const { status, refresh } = useConnection();
  const { push } = useToast();
  const [retrying, setRetrying] = useState(false);
  const [details, setDetails] = useState(false);

  if (!status) return null;

  // Only show when we are actively in trouble. "polling" mode is fine
  // (degraded but working); we surface a slim warning for it though.
  const offline = status.mode === "offline";
  const pollingOnly = status.mode === "polling" && status.sseConnected === false;
  if (!offline && !pollingOnly) return null;

  const reason = (status.lastErrorReason || "unknown") as ConnectionErrorReason;
  const meta = REASON_META[reason] ?? REASON_META.unknown;
  const Icon = offline ? meta.icon : Wifi;

  const code = status.lastErrorCode || (offline ? "UNREACHABLE" : "SSE_DOWN");
  const title = offline
    ? status.lastErrorTitle || "Monitor tool is not connected"
    : "Realtime channel offline — falling back to polling";
  const hint =
    status.lastErrorHint ||
    (offline
      ? "The connector cannot reach Monitool right now. New backups won't be discovered until this clears."
      : "We'll still pull updates every poll interval. Long-running events may show with a small delay.");

  const onRetry = async () => {
    setRetrying(true);
    try {
      await api.ForcePoll();
      await refresh();
      push({ level: "success", title: "Retry triggered" });
    } catch (e: unknown) {
      push({
        level: "error",
        title: "Retry failed",
        body: String((e as Error).message ?? e),
      });
    } finally {
      setRetrying(false);
    }
  };

  return (
    <div
      role="alert"
      className={`border-b ${meta.accent} ${meta.bg} px-6 py-3`}
    >
      <div className="flex items-start gap-3">
        <Icon className={`mt-0.5 h-5 w-5 ${offline ? "" : "opacity-80"}`} />
        <div className="flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold text-foreground">
              {title}
            </span>
            <code className="rounded bg-background/60 px-1.5 py-0.5 font-mono text-[11px] text-foreground/90">
              {code}
            </code>
            {status.lastErrorAt && (
              <span className="text-xs text-muted-foreground">
                at {new Date(status.lastErrorAt).toLocaleTimeString()}
              </span>
            )}
          </div>
          <p className="mt-1 text-xs text-muted-foreground">{hint}</p>

          {details && status.lastError && (
            <pre className="mt-2 max-h-32 overflow-auto rounded bg-background/60 p-2 text-[11px] text-muted-foreground">
              {status.lastError}
            </pre>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <Button
            size="sm"
            variant="secondary"
            onClick={onRetry}
            disabled={retrying}
          >
            <RefreshCcw
              className={`h-3.5 w-3.5 ${retrying ? "animate-spin" : ""}`}
            />
            {retrying ? "Retrying…" : "Retry now"}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => setDetails((v) => !v)}
            aria-label={details ? "Hide details" : "Show details"}
          >
            {details ? <X className="h-3.5 w-3.5" /> : "Details"}
          </Button>
        </div>
      </div>
    </div>
  );
}
