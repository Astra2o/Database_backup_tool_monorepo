import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { NavLink } from "react-router-dom";
import { LayoutDashboard, ServerCog, ListChecks, History, Settings, HardDrive } from "lucide-react";
import { cn } from "@/lib/utils";
const NAV = [
    { to: "/", label: "Dashboard", icon: LayoutDashboard, end: true },
    { to: "/servers", label: "Servers", icon: ServerCog },
    { to: "/queue", label: "Queue", icon: ListChecks },
    { to: "/history", label: "History", icon: History },
    { to: "/settings", label: "Settings", icon: Settings },
];
export function Sidebar() {
    return (_jsxs("aside", { className: "hidden w-60 shrink-0 border-r border-border/60 bg-card/40 md:flex md:flex-col", children: [_jsxs("div", { className: "flex items-center gap-2 px-5 pt-5 pb-4", children: [_jsx("div", { className: "grid h-9 w-9 place-items-center rounded-lg bg-primary/10 text-primary", children: _jsx(HardDrive, { className: "h-5 w-5" }) }), _jsxs("div", { children: [_jsx("div", { className: "text-sm font-semibold leading-tight", children: "DB Backup" }), _jsx("div", { className: "text-xs text-muted-foreground", children: "Collector" })] })] }), _jsx("nav", { className: "mt-2 flex flex-1 flex-col gap-0.5 px-2", children: NAV.map(({ to, label, icon: Icon, end }) => (_jsxs(NavLink, { to: to, end: end, className: ({ isActive }) => cn("flex items-center gap-3 rounded-md px-3 py-2 text-sm font-medium transition-colors", isActive
                        ? "bg-primary/10 text-foreground"
                        : "text-muted-foreground hover:bg-muted/40 hover:text-foreground"), children: [_jsx(Icon, { className: "h-4 w-4" }), label] }, to))) }), _jsx("div", { className: "px-4 py-4 text-xs text-muted-foreground", children: "v0.1.0 \u00B7 Phase 1" })] }));
}
