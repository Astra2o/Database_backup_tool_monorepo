import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { useState } from "react";
import { HardDrive, KeyRound, Globe2, Server } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api } from "@/lib/api";
import { useToast } from "@/components/ui/toaster";
export function Onboarding({ defaultMonitoolUrl, defaultMachineName, onRegistered }) {
    const [monitoolUrl, setMonitoolUrl] = useState(defaultMonitoolUrl ?? "");
    const [activationKey, setActivationKey] = useState("");
    const [machineName, setMachineName] = useState(defaultMachineName ?? "");
    const [busy, setBusy] = useState(false);
    const { push } = useToast();
    const handleSubmit = async (e) => {
        e.preventDefault();
        setBusy(true);
        try {
            const res = await api.Register({
                monitoolUrl: monitoolUrl.trim(),
                activationKey: activationKey.trim(),
                machineName: machineName.trim(),
            });
            push({
                level: "success",
                title: "Connector registered",
                body: `Collector ID: ${res.collectorId.slice(0, 8)}…`,
            });
            onRegistered();
        }
        catch (err) {
            push({
                level: "error",
                title: "Registration failed",
                body: String(err.message ?? err),
            });
        }
        finally {
            setBusy(false);
        }
    };
    return (_jsx("div", { className: "grid min-h-screen place-items-center bg-background p-6", children: _jsxs("div", { className: "w-full max-w-2xl", children: [_jsxs("div", { className: "mb-8 flex items-center gap-3", children: [_jsx("div", { className: "grid h-12 w-12 place-items-center rounded-xl bg-primary/10 text-primary", children: _jsx(HardDrive, { className: "h-6 w-6" }) }), _jsxs("div", { children: [_jsx("h1", { className: "text-2xl font-semibold", children: "EK Backup Connector" }), _jsx("p", { className: "text-sm text-muted-foreground", children: "Connect this PC to Monitool to receive and store backups." })] })] }), _jsxs(Card, { children: [_jsxs(CardHeader, { children: [_jsx(CardTitle, { children: "Register this connector" }), _jsx(CardDescription, { children: "An admin can generate an activation key in Monitool under Backups \u2192 Connectors \u2192 Generate Key." })] }), _jsx(CardContent, { children: _jsxs("form", { onSubmit: handleSubmit, className: "grid gap-5", children: [_jsxs("div", { className: "grid gap-2", children: [_jsxs(Label, { htmlFor: "url", className: "flex items-center gap-1.5", children: [_jsx(Globe2, { className: "h-3.5 w-3.5" }), " Monitool URL"] }), _jsx(Input, { id: "url", required: true, type: "url", placeholder: "https://monitool.example.com", value: monitoolUrl, onChange: (e) => setMonitoolUrl(e.target.value) }), _jsx("p", { className: "text-xs text-muted-foreground", children: "Use HTTPS. Self-signed certificates can be pinned in Settings later." })] }), _jsxs("div", { className: "grid gap-2", children: [_jsxs(Label, { htmlFor: "key", className: "flex items-center gap-1.5", children: [_jsx(KeyRound, { className: "h-3.5 w-3.5" }), " Activation key"] }), _jsx(Input, { id: "key", required: true, spellCheck: false, placeholder: "COL-A1B2-C3D4-E5F6", value: activationKey, onChange: (e) => setActivationKey(e.target.value) })] }), _jsxs("div", { className: "grid gap-2", children: [_jsxs(Label, { htmlFor: "machine", className: "flex items-center gap-1.5", children: [_jsx(Server, { className: "h-3.5 w-3.5" }), " Machine name"] }), _jsx(Input, { id: "machine", required: true, value: machineName, onChange: (e) => setMachineName(e.target.value), placeholder: "office-pc-01" }), _jsx("p", { className: "text-xs text-muted-foreground", children: "Shown on the Monitool dashboard so admins can identify this PC." })] }), _jsx(Button, { type: "submit", disabled: busy, className: "mt-2", children: busy ? "Registering…" : "Register connector" })] }) })] }), _jsx("p", { className: "mt-6 text-center text-xs text-muted-foreground", children: "Credentials are stored encrypted using the Windows Data Protection API (current user only)." })] }) }));
}
