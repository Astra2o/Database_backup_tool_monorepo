"use client";

import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  ExternalLink,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  Package,
} from "lucide-react";
import { format } from "date-fns";

interface Report {
  id: number;
  report_date: string;
  total_servers: number;
  succeeded: number;
  partial: number;
  failed_jobs: number;
  delivery_failed: number;
  cancelled: number;
  manual_count: number;
  total_size_bytes: number;
  slowest_server_name: string | null;
  slowest_duration_seconds: number | null;
  email_sent: boolean;
}

function formatSize(bytes: number): string {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${units[i]}`;
}

export function ReportsClient({ reports }: { reports: Report[] }) {
  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Backup Reports</h1>
        <p className="text-muted-foreground">
          Daily backup digest reports with success/failure breakdown
        </p>
      </div>

      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Date</TableHead>
              <TableHead className="text-center">Total</TableHead>
              <TableHead className="text-center">
                <span className="inline-flex items-center justify-center gap-1">
                  <CheckCircle2 className="h-3.5 w-3.5 text-green-600" />
                  OK
                </span>
              </TableHead>
              <TableHead className="text-center">
                <span className="inline-flex items-center justify-center gap-1">
                  <AlertTriangle className="h-3.5 w-3.5 text-orange-500" />
                  Partial
                </span>
              </TableHead>
              <TableHead className="text-center">
                <span className="inline-flex items-center justify-center gap-1">
                  <XCircle className="h-3.5 w-3.5 text-red-500" />
                  Failed
                </span>
              </TableHead>
              <TableHead className="text-center">
                <span className="inline-flex items-center justify-center gap-1">
                  <Package className="h-3.5 w-3.5 text-muted-foreground" />
                  Delivery
                </span>
              </TableHead>
              <TableHead>Size</TableHead>
              <TableHead>Slowest</TableHead>
              <TableHead>Email</TableHead>
              <TableHead className="w-[50px]" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {reports.length === 0 ? (
              <TableRow>
                <TableCell colSpan={10} className="h-24 text-center">
                  No reports yet. Reports are generated daily.
                </TableCell>
              </TableRow>
            ) : (
              reports.map((report) => {
                const hasIssues = report.failed_jobs > 0 || report.delivery_failed > 0 || report.partial > 0;
                return (
                  <TableRow key={report.id} className={hasIssues ? "bg-red-50/50 dark:bg-red-950/20" : ""}>
                    <TableCell className="font-medium">
                      {format(new Date(report.report_date), "EEE, MMM d, yyyy")}
                    </TableCell>
                    <TableCell className="text-center">{report.total_servers}</TableCell>
                    <TableCell className="text-center text-green-600">{report.succeeded}</TableCell>
                    <TableCell className="text-center text-orange-500">
                      {report.partial > 0 ? report.partial : "—"}
                    </TableCell>
                    <TableCell className="text-center text-red-500">
                      {report.failed_jobs > 0 ? report.failed_jobs : "—"}
                    </TableCell>
                    <TableCell className="text-center text-red-500">
                      {report.delivery_failed > 0 ? report.delivery_failed : "—"}
                    </TableCell>
                    <TableCell>{formatSize(report.total_size_bytes)}</TableCell>
                    <TableCell>
                      {report.slowest_server_name ? (
                        <span className="text-sm">
                          {report.slowest_server_name}{" "}
                          <span className="text-muted-foreground">
                            ({Math.round((report.slowest_duration_seconds || 0) / 60)}m)
                          </span>
                        </span>
                      ) : (
                        "—"
                      )}
                    </TableCell>
                    <TableCell>
                      <Badge variant={report.email_sent ? "default" : "outline"} className="text-xs">
                        {report.email_sent ? "Sent" : "No"}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      <Link
                        href={`/backup/reports/${report.id}`}
                        className="text-muted-foreground hover:text-foreground"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                      </Link>
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}
