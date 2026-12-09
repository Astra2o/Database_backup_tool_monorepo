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
  return (
    <aside className="hidden w-60 shrink-0 border-r border-border/60 bg-card/40 md:flex md:flex-col">
      <div className="flex items-center gap-2 px-5 pt-5 pb-4">
        <div className="grid h-9 w-9 place-items-center rounded-lg bg-primary/10 text-primary">
          <HardDrive className="h-5 w-5" />
        </div>
        <div>
          <div className="text-sm font-semibold leading-tight">DB Backup</div>
          <div className="text-xs text-muted-foreground">Collector</div>
        </div>
      </div>
      <nav className="mt-2 flex flex-1 flex-col gap-0.5 px-2">
        {NAV.map(({ to, label, icon: Icon, end }) => (
          <NavLink
            key={to}
            to={to}
            end={end}
            className={({ isActive }) =>
              cn(
                "flex items-center gap-3 rounded-md px-3 py-2 text-sm font-medium transition-colors",
                isActive
                  ? "bg-primary/10 text-foreground"
                  : "text-muted-foreground hover:bg-muted/40 hover:text-foreground"
              )
            }
          >
            <Icon className="h-4 w-4" />
            {label}
          </NavLink>
        ))}
      </nav>
      <div className="px-4 py-4 text-xs text-muted-foreground">
        v0.1.0 · Phase 1
      </div>
    </aside>
  );
}
