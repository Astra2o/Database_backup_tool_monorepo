import { jsx as _jsx } from "react/jsx-runtime";
import * as React from "react";
import { cn } from "@/lib/utils";
export const Progress = React.forwardRef(({ className, value, max = 100, ...props }, ref) => {
    const pct = Math.min(Math.max((value / max) * 100, 0), 100);
    return (_jsx("div", { ref: ref, className: cn("relative h-2 w-full overflow-hidden rounded-full bg-secondary", className), ...props, children: _jsx("div", { className: "h-full bg-primary transition-[width] duration-300 ease-out", style: { width: `${pct}%` } }) }));
});
Progress.displayName = "Progress";
