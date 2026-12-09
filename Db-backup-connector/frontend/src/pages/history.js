import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { useEffect, useMemo, useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue, } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow, } from "@/components/ui/table";
import { api } from "@/lib/api";
import { formatBytes, formatDateTime, formatDuration } from "@/lib/utils";
import { useToast } from "@/components/ui/toaster";
// Radix Select forbids value="" on a SelectItem (it reserves "" for the
// no-selection state). We model the "no filter" choice with a sentinel
// and translate at the boundary when calling the binding.
const ALL = "__all__";
export function HistoryPage() {
    const [items, setItems] = useState([]);
    const [filter, setFilter] = useState(ALL);
    const [search, setSearch] = useState("");
    const { push } = useToast();
    useEffect(() => {
        (async () => {
            try {
                const h = await api.GetHistory({
                    outcome: filter === ALL ? "" : filter,
                    limit: 200,
                });
                setItems(Array.isArray(h) ? h : []);
            }
            catch (e) {
                push({ level: "error", title: "Could not load history", body: String(e.message ?? e) });
            }
        })();
    }, [filter, push]);
    const filtered = useMemo(() => {
        if (!search.trim())
            return items;
        const s = search.toLowerCase();
        return items.filter((i) => i.fileName.toLowerCase().includes(s) || i.serverName.toLowerCase().includes(s));
    }, [items, search]);
    return (_jsxs("div", { className: "grid gap-6", children: [_jsxs("div", { children: [_jsx("h2", { className: "text-xl font-semibold", children: "History" }), _jsx("p", { className: "text-sm text-muted-foreground", children: "Every download attempt, kept until retention deletes the file." })] }), _jsxs(Card, { children: [_jsxs(CardHeader, { className: "flex flex-row items-center justify-between gap-3 pb-2", children: [_jsxs("div", { children: [_jsx(CardTitle, { className: "text-base", children: "Last 200" }), _jsx(CardDescription, { children: "Filter by outcome or search by name." })] }), _jsxs("div", { className: "flex w-full max-w-sm gap-2", children: [_jsx(Input, { placeholder: "Search server or file\u2026", value: search, onChange: (e) => setSearch(e.target.value) }), _jsxs(Select, { value: filter, onValueChange: (v) => setFilter(v), children: [_jsx(SelectTrigger, { className: "w-40", children: _jsx(SelectValue, { placeholder: "All outcomes" }) }), _jsxs(SelectContent, { children: [_jsx(SelectItem, { value: ALL, children: "All outcomes" }), _jsx(SelectItem, { value: "success", children: "Success" }), _jsx(SelectItem, { value: "failed", children: "Failed" }), _jsx(SelectItem, { value: "sha_mismatch", children: "SHA mismatch" }), _jsx(SelectItem, { value: "revoked", children: "Revoked" })] })] })] })] }), _jsx(CardContent, { className: "p-0", children: _jsxs(Table, { children: [_jsx(TableHeader, { children: _jsxs(TableRow, { children: [_jsx(TableHead, { children: "When" }), _jsx(TableHead, { children: "Server" }), _jsx(TableHead, { children: "File" }), _jsx(TableHead, { children: "Outcome" }), _jsx(TableHead, { children: "Size" }), _jsx(TableHead, { children: "Duration" }), _jsx(TableHead, { children: "Stored?" })] }) }), _jsxs(TableBody, { children: [filtered.length === 0 && (_jsx(TableRow, { children: _jsx(TableCell, { colSpan: 7, className: "text-center text-sm text-muted-foreground py-8", children: "No history yet." }) })), filtered.map((h) => (_jsxs(TableRow, { children: [_jsx(TableCell, { className: "text-xs text-muted-foreground", children: formatDateTime(h.downloadedAt) }), _jsx(TableCell, { className: "text-sm", children: h.serverName }), _jsxs(TableCell, { className: "text-sm", children: [h.fileName, h.errorMessage && (_jsx("div", { className: "text-xs text-red-400 line-clamp-1", children: h.errorMessage }))] }), _jsx(TableCell, { children: outcomeBadge(h.outcome) }), _jsx(TableCell, { className: "text-xs tabular-nums", children: formatBytes(h.fileSize) }), _jsx(TableCell, { className: "text-xs tabular-nums", children: formatDuration(h.durationMs) }), _jsx(TableCell, { children: h.purgedAt ? (_jsx(Badge, { variant: "outline", children: "Purged" })) : h.filePath ? (_jsx(Badge, { variant: "success", children: "On disk" })) : (_jsx(Badge, { variant: "outline", children: "\u2014" })) })] }, h.id)))] })] }) })] })] }));
}
function outcomeBadge(o) {
    switch (o) {
        case "success":
            return _jsx(Badge, { variant: "success", children: "Success" });
        case "failed":
            return _jsx(Badge, { variant: "destructive", children: "Failed" });
        case "sha_mismatch":
            return _jsx(Badge, { variant: "warning", children: "SHA mismatch" });
        case "revoked":
            return _jsx(Badge, { variant: "warning", children: "Revoked" });
    }
}
