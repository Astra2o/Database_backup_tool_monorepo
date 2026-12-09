import { getReportById } from "@/lib/queries/backup-reports";
import { notFound } from "next/navigation";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { format } from "date-fns";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button";

export const dynamic = "force-dynamic";

function formatSize(bytes: number): string {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${units[i]}`;
}

export default async function ReportDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const report = await getReportById(parseInt(id));
  if (!report) notFound();

  const breakdown = report.breakdown ? JSON.parse(typeof report.breakdown === "string" ? report.breakdown : JSON.stringify(report.breakdown)) : [];

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <Button variant="ghost" size="icon" render={<Link href="/backup/reports" />}>
          <ArrowLeft className="h-4 w-4" />
        </Button>
        <div>
          <h1 className="text-2xl font-bold tracking-tight">
            Backup Report — {format(new Date(report.report_date), "EEE, MMMM d, yyyy")}
          </h1>
          <p className="text-muted-foreground">
            Detailed breakdown of daily backup results
          </p>
        </div>
      </div>

      <div className="grid gap-4 md:grid-cols-4">
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium">Total Servers</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{report.total_servers}</div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium text-green-600">Succeeded</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold text-green-600">{report.succeeded}</div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium text-red-500">Failed</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold text-red-500">{report.failed_jobs}</div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium">Total Size</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{formatSize(report.total_size_bytes)}</div>
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-4 md:grid-cols-3">
        <Card>
          <CardContent className="pt-6">
            <div className="text-sm text-muted-foreground">Partial</div>
            <div className="text-xl font-bold text-orange-500">{report.partial}</div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-6">
            <div className="text-sm text-muted-foreground">Delivery Failed</div>
            <div className="text-xl font-bold text-red-500">{report.delivery_failed}</div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-6">
            <div className="text-sm text-muted-foreground">Manual Runs</div>
            <div className="text-xl font-bold">{report.manual_count}</div>
          </CardContent>
        </Card>
      </div>

      {report.slowest_server_name && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Slowest Backup</CardTitle>
          </CardHeader>
          <CardContent>
            <span className="font-medium">{report.slowest_server_name}</span>
            <span className="text-muted-foreground ml-2">
              — {Math.round((report.slowest_duration_seconds || 0) / 60)} minutes
            </span>
          </CardContent>
        </Card>
      )}

      {breakdown.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Server Breakdown</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-2">
              {breakdown.map((item: { server_name: string; status: string; error_message?: string; size?: number; duration_seconds?: number }, idx: number) => (
                <div key={idx} className="flex items-center justify-between py-2 border-b last:border-b-0">
                  <div className="flex items-center gap-2">
                    <span className="font-medium">{item.server_name || "Unknown"}</span>
                    <Badge
                      variant={item.status === "completed" ? "default" : item.status === "failed" ? "destructive" : "outline"}
                      className="text-xs"
                    >
                      {item.status}
                    </Badge>
                  </div>
                  <div className="flex items-center gap-4 text-sm text-muted-foreground">
                    {item.size ? <span>{formatSize(item.size)}</span> : null}
                    {item.duration_seconds ? <span>{Math.round(item.duration_seconds / 60)}m</span> : null}
                    {item.error_message ? <span className="text-red-500 max-w-[200px] truncate">{item.error_message}</span> : null}
                  </div>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
