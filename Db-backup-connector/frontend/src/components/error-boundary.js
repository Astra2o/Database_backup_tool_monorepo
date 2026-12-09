import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import React from "react";
import { AlertTriangle, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
/**
 * App-wide error boundary. Catches a render-time crash anywhere
 * downstream and shows a recoverable error card instead of a blank
 * window. Logs the failure to the console for debugging via Wails dev.
 */
export class ErrorBoundary extends React.Component {
    state = { error: null };
    static getDerivedStateFromError(error) {
        return { error };
    }
    componentDidCatch(error, info) {
        // eslint-disable-next-line no-console
        console.error("ErrorBoundary caught:", error, info);
    }
    reset = () => this.setState({ error: null });
    render() {
        const { error } = this.state;
        if (!error)
            return this.props.children;
        return (_jsx("div", { className: "grid min-h-[60vh] place-items-center p-6", children: _jsxs("div", { className: "w-full max-w-lg rounded-xl border border-destructive/40 bg-card p-6 shadow-xl", children: [_jsxs("div", { className: "mb-3 flex items-center gap-2 text-destructive", children: [_jsx(AlertTriangle, { className: "h-5 w-5" }), _jsx("h3", { className: "text-base font-semibold", children: "Something went wrong" })] }), _jsx("p", { className: "text-sm text-muted-foreground", children: error.message || "An unexpected UI error occurred." }), error.stack && (_jsx("pre", { className: "mt-3 max-h-48 overflow-auto rounded-md bg-muted/40 p-3 text-xs leading-snug", children: error.stack })), _jsx("div", { className: "mt-4 flex justify-end", children: _jsxs(Button, { onClick: this.reset, variant: "secondary", children: [_jsx(RotateCcw, { className: "h-4 w-4" }), " Try again"] }) })] }) }));
    }
}
