import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import * as React from "react";
import { CheckCircle2, AlertTriangle, Info, X, XCircle } from "lucide-react";
import { cn } from "@/lib/utils";
const Ctx = React.createContext({ push: () => { } });
export function useToast() {
    return React.useContext(Ctx);
}
const ICONS = {
    info: _jsx(Info, { className: "h-4 w-4 text-sky-400" }),
    success: _jsx(CheckCircle2, { className: "h-4 w-4 text-emerald-400" }),
    warning: _jsx(AlertTriangle, { className: "h-4 w-4 text-amber-400" }),
    error: _jsx(XCircle, { className: "h-4 w-4 text-red-400" }),
};
export function ToasterProvider({ children }) {
    const [toasts, setToasts] = React.useState([]);
    const push = React.useCallback((t) => {
        const id = crypto.randomUUID();
        const item = { ttlMs: 4500, ...t, id };
        setToasts((prev) => [...prev, item]);
        setTimeout(() => {
            setToasts((prev) => prev.filter((x) => x.id !== id));
        }, item.ttlMs);
    }, []);
    const remove = (id) => setToasts((prev) => prev.filter((t) => t.id !== id));
    return (_jsxs(Ctx.Provider, { value: { push }, children: [children, _jsx("div", { className: "pointer-events-none fixed bottom-4 right-4 z-[1000] flex w-80 flex-col gap-2", children: toasts.map((t) => (_jsx("div", { className: cn("pointer-events-auto rounded-lg border border-border/60 bg-card/95 p-3 shadow-xl backdrop-blur transition-all"), children: _jsxs("div", { className: "flex items-start gap-2", children: [_jsx("div", { className: "mt-0.5", children: ICONS[t.level] }), _jsxs("div", { className: "flex-1", children: [_jsx("div", { className: "text-sm font-semibold leading-tight", children: t.title }), t.body && (_jsx("div", { className: "mt-1 text-xs text-muted-foreground", children: t.body }))] }), _jsx("button", { onClick: () => remove(t.id), className: "text-muted-foreground hover:text-foreground", children: _jsx(X, { className: "h-3.5 w-3.5" }) })] }) }, t.id))) })] }));
}
