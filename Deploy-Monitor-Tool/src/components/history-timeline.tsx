"use client";

import { format } from "date-fns";
import { Badge } from "@/components/ui/badge";
import { Clock, ArrowRight, MessageSquare } from "lucide-react";

interface HistoryEntry {
  id: number;
  field_changed: string;
  old_value: string | null;
  new_value: string | null;
  note: string | null;
  created_at: string;
  editor_name: string;
}

const fieldLabels: Record<string, string> = {
  origin: "Origin",
  service_type: "Service Type",
  name: "Name",
  creation_date: "Creation Date",
  expiry_date: "Expiry Date",
  deletion_date: "Deletion Date",
  customer_id: "Customer ID",
  order_id: "Order ID",
  status: "Status",
  godaddy_account_id: "GoDaddy Account",
};

export function HistoryTimeline({ history }: { history: HistoryEntry[] }) {
  if (history.length === 0) {
    return (
      <div className="py-8 text-center text-muted-foreground">
        No edit history yet
      </div>
    );
  }

  const groupedByTimestamp = new Map<string, HistoryEntry[]>();
  for (const entry of history) {
    const key = `${entry.created_at}-${entry.editor_name}-${entry.note || ""}`;
    if (!groupedByTimestamp.has(key)) {
      groupedByTimestamp.set(key, []);
    }
    groupedByTimestamp.get(key)!.push(entry);
  }

  return (
    <div className="relative space-y-6">
      <div className="absolute left-[17px] top-2 bottom-2 w-px bg-border" />
      {Array.from(groupedByTimestamp.entries()).map(([key, entries]) => {
        const first = entries[0];
        return (
          <div key={key} className="relative pl-10">
            <div className="absolute left-0 top-1 flex h-9 w-9 items-center justify-center rounded-full border bg-background">
              <Clock className="h-4 w-4 text-muted-foreground" />
            </div>
            <div className="space-y-2">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-medium text-sm">{first.editor_name}</span>
                <span className="text-xs text-muted-foreground">
                  {format(new Date(first.created_at), "MMM d, yyyy 'at' HH:mm")}
                </span>
              </div>
              <div className="space-y-1.5">
                {entries.map((entry) => (
                  <div
                    key={entry.id}
                    className="flex items-center gap-2 text-sm flex-wrap"
                  >
                    <Badge variant="outline" className="text-xs">
                      {fieldLabels[entry.field_changed] || entry.field_changed}
                    </Badge>
                    <span className="text-muted-foreground line-through">
                      {entry.old_value || "(empty)"}
                    </span>
                    <ArrowRight className="h-3 w-3 text-muted-foreground" />
                    <span className="font-medium">
                      {entry.new_value || "(empty)"}
                    </span>
                  </div>
                ))}
              </div>
              {first.note && (
                <div className="flex items-start gap-2 mt-2 p-2 rounded bg-muted text-sm">
                  <MessageSquare className="h-3.5 w-3.5 mt-0.5 text-muted-foreground" />
                  <span>{first.note}</span>
                </div>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
