import { useEffect, useMemo, useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { api, type HistoryItem, type HistoryOutcome } from "@/lib/api";
import { formatBytes, formatDateTime, formatDuration } from "@/lib/utils";
import { useToast } from "@/components/ui/toaster";

// Radix Select forbids value="" on a SelectItem (it reserves "" for the
// no-selection state). We model the "no filter" choice with a sentinel
// and translate at the boundary when calling the binding.
const ALL = "__all__";
type OutcomeFilter = HistoryOutcome | typeof ALL;

export function HistoryPage() {
  const [items, setItems] = useState<HistoryItem[]>([]);
  const [filter, setFilter] = useState<OutcomeFilter>(ALL);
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
      } catch (e) {
        push({ level: "error", title: "Could not load history", body: String((e as Error).message ?? e) });
      }
    })();
  }, [filter, push]);

  const filtered = useMemo(() => {
    if (!search.trim()) return items;
    const s = search.toLowerCase();
    return items.filter(
      (i) => i.fileName.toLowerCase().includes(s) || i.serverName.toLowerCase().includes(s)
    );
  }, [items, search]);

  return (
    <div className="grid gap-6">
      <div>
        <h2 className="text-xl font-semibold">History</h2>
        <p className="text-sm text-muted-foreground">
          Every download attempt, kept until retention deletes the file.
        </p>
      </div>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-3 pb-2">
          <div>
            <CardTitle className="text-base">Last 200</CardTitle>
            <CardDescription>Filter by outcome or search by name.</CardDescription>
          </div>
          <div className="flex w-full max-w-sm gap-2">
            <Input
              placeholder="Search server or file…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <Select value={filter} onValueChange={(v) => setFilter(v as OutcomeFilter)}>
              <SelectTrigger className="w-40">
                <SelectValue placeholder="All outcomes" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>All outcomes</SelectItem>
                <SelectItem value="success">Success</SelectItem>
                <SelectItem value="failed">Failed</SelectItem>
                <SelectItem value="sha_mismatch">SHA mismatch</SelectItem>
                <SelectItem value="revoked">Revoked</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </CardHeader>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>When</TableHead>
                <TableHead>Server</TableHead>
                <TableHead>File</TableHead>
                <TableHead>Outcome</TableHead>
                <TableHead>Size</TableHead>
                <TableHead>Duration</TableHead>
                <TableHead>Stored?</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filtered.length === 0 && (
                <TableRow>
                  <TableCell colSpan={7} className="text-center text-sm text-muted-foreground py-8">
                    No history yet.
                  </TableCell>
                </TableRow>
              )}
              {filtered.map((h) => (
                <TableRow key={h.id}>
                  <TableCell className="text-xs text-muted-foreground">{formatDateTime(h.downloadedAt)}</TableCell>
                  <TableCell className="text-sm">{h.serverName}</TableCell>
                  <TableCell className="text-sm">
                    {h.fileName}
                    {h.errorMessage && (
                      <div className="text-xs text-red-400 line-clamp-1">{h.errorMessage}</div>
                    )}
                  </TableCell>
                  <TableCell>{outcomeBadge(h.outcome)}</TableCell>
                  <TableCell className="text-xs tabular-nums">{formatBytes(h.fileSize)}</TableCell>
                  <TableCell className="text-xs tabular-nums">{formatDuration(h.durationMs)}</TableCell>
                  <TableCell>
                    {h.purgedAt ? (
                      <Badge variant="outline">Purged</Badge>
                    ) : h.filePath ? (
                      <Badge variant="success">On disk</Badge>
                    ) : (
                      <Badge variant="outline">—</Badge>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}

function outcomeBadge(o: HistoryOutcome) {
  switch (o) {
    case "success":
      return <Badge variant="success">Success</Badge>;
    case "failed":
      return <Badge variant="destructive">Failed</Badge>;
    case "sha_mismatch":
      return <Badge variant="warning">SHA mismatch</Badge>;
    case "revoked":
      return <Badge variant="warning">Revoked</Badge>;
  }
}
