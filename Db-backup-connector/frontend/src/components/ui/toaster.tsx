import * as React from "react";
import { CheckCircle2, AlertTriangle, Info, X, XCircle } from "lucide-react";
import { cn } from "@/lib/utils";

export type ToastLevel = "info" | "success" | "warning" | "error";

export interface Toast {
  id: string;
  level: ToastLevel;
  title: string;
  body?: string;
  ttlMs?: number;
}

interface ToastCtx {
  push: (t: Omit<Toast, "id">) => void;
}

const Ctx = React.createContext<ToastCtx>({ push: () => {} });

export function useToast() {
  return React.useContext(Ctx);
}

const ICONS: Record<ToastLevel, React.ReactNode> = {
  info: <Info className="h-4 w-4 text-sky-400" />,
  success: <CheckCircle2 className="h-4 w-4 text-emerald-400" />,
  warning: <AlertTriangle className="h-4 w-4 text-amber-400" />,
  error: <XCircle className="h-4 w-4 text-red-400" />,
};

export function ToasterProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = React.useState<Toast[]>([]);

  const push = React.useCallback((t: Omit<Toast, "id">) => {
    const id = crypto.randomUUID();
    const item: Toast = { ttlMs: 4500, ...t, id };
    setToasts((prev) => [...prev, item]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((x) => x.id !== id));
    }, item.ttlMs);
  }, []);

  const remove = (id: string) =>
    setToasts((prev) => prev.filter((t) => t.id !== id));

  return (
    <Ctx.Provider value={{ push }}>
      {children}
      <div className="pointer-events-none fixed bottom-4 right-4 z-[1000] flex w-80 flex-col gap-2">
        {toasts.map((t) => (
          <div
            key={t.id}
            className={cn(
              "pointer-events-auto rounded-lg border border-border/60 bg-card/95 p-3 shadow-xl backdrop-blur transition-all"
            )}
          >
            <div className="flex items-start gap-2">
              <div className="mt-0.5">{ICONS[t.level]}</div>
              <div className="flex-1">
                <div className="text-sm font-semibold leading-tight">{t.title}</div>
                {t.body && (
                  <div className="mt-1 text-xs text-muted-foreground">
                    {t.body}
                  </div>
                )}
              </div>
              <button
                onClick={() => remove(t.id)}
                className="text-muted-foreground hover:text-foreground"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        ))}
      </div>
    </Ctx.Provider>
  );
}
