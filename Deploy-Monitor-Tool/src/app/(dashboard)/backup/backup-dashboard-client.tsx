"use client";

import { useCallback, useState, useTransition } from "react";
import Link from "next/link";
import { format, subDays } from "date-fns";
import {
  Database,
  Clock,
  Loader2,
  Upload,
  Download,
  CheckCircle,
  AlertTriangle,
  XCircle,
  Radio,
  RefreshCw,
  FileText,
  ExternalLink,
} from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { toast } from "sonner";
import {
  fetchBackupDashboardAction,
  refreshBackupDashboardAction,
} from "@/actions/backups";

interface JobStats {
  total: number;
  scheduled: number;
  in_progress: number;
  completed: number;
  failed: number;
  cancelled: number;
  manual: number;
}

interface BackupStats {
  total: number;
  awaiting_pickup: number;
  downloading: number;
  downloaded: number;
  partial: number;
  failed: number;
  total_size: number;
}

interface Collector {
  id: number;
  collector_id: string;
  machine_name: string;
  priority: number;
  is_active: boolean;
  last_heartbeat_at: string | null;
}

interface ReportSummary {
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
  updated_at: string | null;
  created_at: string;
  breakdown: unknown;
}

interface DashboardData {
  date: string;
  jobStats: JobStats;
  backupStats: BackupStats;
  collectors: Collector[];
  report: ReportSummary | null;
}

interface Props {
  initialData: DashboardData;
  todayDate: string;
}

function formatSize(bytes: number): string {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${units[i]}`;
}

function isOnline(heartbeat: string | null): boolean {
  if (!heartbeat) return false;
  return Date.now() - new Date(heartbeat).getTime() < 120000;
}

function toLocalDateString(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function yesterdayDate(): string {
  return toLocalDateString(subDays(new Date(), 1));
}

function normalizeJobStats(raw: JobStats | Record<string, number>): JobStats {
  return {
    total: Number(raw.total || 0),
    scheduled: Number(raw.scheduled || 0),
    in_progress: Number(raw.in_progress || 0),
    completed: Number(raw.completed || 0),
    failed: Number(raw.failed || 0),
    cancelled: Number(raw.cancelled || 0),
    manual: Number(raw.manual || 0),
  };
}

function normalizeBackupStats(raw: BackupStats | Record<string, number>): BackupStats {
  return {
    total: Number(raw.total || 0),
    awaiting_pickup: Number(raw.awaiting_pickup || 0),
    downloading: Number(raw.downloading || 0),
    downloaded: Number(raw.downloaded || 0),
    partial: Number(raw.partial || 0),
    failed: Number(raw.failed || 0),
    total_size: Number(raw.total_size || 0),
  };
}

const statCards = [
  { key: "total", label: "Total Jobs", icon: Database, color: "text-blue-500" },
  { key: "scheduled", label: "Scheduled", icon: Clock, color: "text-slate-500" },
  { key: "in_progress", label: "In Progress", icon: Loader2, color: "text-yellow-500" },
  { key: "awaiting_pickup", label: "Awaiting Pickup", icon: Upload, color: "text-indigo-500" },
  { key: "downloading", label: "Downloading", icon: Download, color: "text-cyan-500" },
  { key: "downloaded", label: "Downloaded", icon: CheckCircle, color: "text-green-500" },
  { key: "partial", label: "Partial", icon: AlertTriangle, color: "text-orange-500" },
  { key: "failed", label: "Failed", icon: XCircle, color: "text-red-500" },
] as const;

function dateHeading(date: string, todayDate: string): string {
  if (date === todayDate) return "Today";
  if (date === yesterdayDate()) return "Yesterday";
  return format(new Date(`${date}T12:00:00`), "EEE, MMM d, yyyy");
}

export function BackupDashboardClient({ initialData, todayDate }: Props) {
  const [data, setData] = useState<DashboardData>({
    ...initialData,
    jobStats: normalizeJobStats(initialData.jobStats),
    backupStats: normalizeBackupStats(initialData.backupStats),
  });
  const [selectedDate, setSelectedDate] = useState(initialData.date);
  const [isPending, startTransition] = useTransition();

  const applyDashboard = useCallback((next: DashboardData) => {
    setData({
      ...next,
      jobStats: normalizeJobStats(next.jobStats),
      backupStats: normalizeBackupStats(next.backupStats),
    });
    setSelectedDate(next.date);
  }, []);

  const loadDate = useCallback(
    (date: string) => {
      startTransition(async () => {
        const result = await fetchBackupDashboardAction(date);
        if ("error" in result) {
          toast.error(result.error);
          return;
        }
        applyDashboard(result.data);
      });
    },
    [applyDashboard]
  );

  const handleRefresh = () => {
    startTransition(async () => {
      const result = await refreshBackupDashboardAction(selectedDate);
      if ("error" in result) {
        toast.error(result.error);
        return;
      }
      applyDashboard(result.data);
      if (result.reportRegenerated) {
        toast.success("Today's report recalculated and updated");
      } else {
        toast.success("Dashboard refreshed");
      }
    });
  };

  const jobStats = data.jobStats;
  const backupStats = data.backupStats;
  const allStats = { ...jobStats, ...backupStats };
  const totalJobs = jobStats.total || 0;
  const completedJobs = jobStats.completed || 0;
  const progressPercent =
    totalJobs > 0 ? Math.round((completedJobs / totalJobs) * 100) : 0;

  const report = data.report?.breakdown != null ? data.report : null;
  const heading = dateHeading(selectedDate, todayDate);

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Backup Dashboard</h1>
          <p className="text-muted-foreground">
            {heading}&apos;s backup overview and pipeline status
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant={selectedDate === todayDate ? "default" : "outline"}
            size="sm"
            disabled={isPending}
            onClick={() => loadDate(todayDate)}
          >
            Today
          </Button>
          <Button
            type="button"
            variant={selectedDate === yesterdayDate() ? "default" : "outline"}
            size="sm"
            disabled={isPending}
            onClick={() => loadDate(yesterdayDate())}
          >
            Yesterday
          </Button>
          <Input
            type="date"
            value={selectedDate}
            max={todayDate}
            disabled={isPending}
            onChange={(e) => {
              if (e.target.value) loadDate(e.target.value);
            }}
            className="w-[150px]"
          />
          <Button
            type="button"
            variant="outline"
            size="icon"
            disabled={isPending}
            onClick={handleRefresh}
            title={
              selectedDate === todayDate
                ? "Refresh — recalculates today's report if older than 30 minutes"
                : "Refresh dashboard for selected day"
            }
          >
            <RefreshCw className={`h-4 w-4 ${isPending ? "animate-spin" : ""}`} />
          </Button>
        </div>
      </div>

      {report ? (
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-base flex items-center gap-2">
              <FileText className="h-4 w-4" />
              Saved Report — {format(new Date(`${report.report_date}T12:00:00`), "MMM d, yyyy")}
            </CardTitle>
            <Link
              href={`/backup/reports/${report.id}`}
              className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1 text-sm"
            >
              View detail
              <ExternalLink className="h-3.5 w-3.5" />
            </Link>
          </CardHeader>
          <CardContent>
            <div className="grid gap-3 sm:grid-cols-2 md:grid-cols-4 lg:grid-cols-7 text-sm">
              <div>
                <div className="text-muted-foreground">Servers</div>
                <div className="text-lg font-semibold">{report.total_servers}</div>
              </div>
              <div>
                <div className="text-muted-foreground">OK</div>
                <div className="text-lg font-semibold text-green-600">{report.succeeded}</div>
              </div>
              <div>
                <div className="text-muted-foreground">Failed</div>
                <div className="text-lg font-semibold text-red-500">{report.failed_jobs}</div>
              </div>
              <div>
                <div className="text-muted-foreground">Partial</div>
                <div className="text-lg font-semibold text-orange-500">{report.partial}</div>
              </div>
              <div>
                <div className="text-muted-foreground">Delivery</div>
                <div className="text-lg font-semibold text-red-500">{report.delivery_failed}</div>
              </div>
              <div>
                <div className="text-muted-foreground">Size</div>
                <div className="text-lg font-semibold">{formatSize(report.total_size_bytes)}</div>
              </div>
              <div>
                <div className="text-muted-foreground">Manual</div>
                <div className="text-lg font-semibold">{report.manual_count}</div>
              </div>
            </div>
            {report.updated_at && (
              <p className="text-xs text-muted-foreground mt-3">
                Last updated {format(new Date(report.updated_at), "MMM d, yyyy HH:mm")}
              </p>
            )}
          </CardContent>
        </Card>
      ) : (
        <Card className="border-dashed">
          <CardContent className="py-4 text-sm text-muted-foreground">
            No saved report for {heading.toLowerCase()}.
            {selectedDate === todayDate
              ? " Click refresh to generate today's report if backups have run."
              : " Select another day or open the Reports page."}
          </CardContent>
        </Card>
      )}

      <div className="grid gap-4 md:grid-cols-4 lg:grid-cols-4">
        {statCards.map((stat) => {
          const Icon = stat.icon;
          const value = allStats[stat.key as keyof typeof allStats] || 0;
          return (
            <Card key={stat.key}>
              <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                <CardTitle className="text-sm font-medium">{stat.label}</CardTitle>
                <Icon className={`h-4 w-4 ${stat.color}`} />
              </CardHeader>
              <CardContent>
                <div className="text-2xl font-bold">{Number(value)}</div>
              </CardContent>
            </Card>
          );
        })}
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{heading}&apos;s Progress</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex items-center justify-between text-sm">
              <span className="text-muted-foreground">
                {completedJobs} of {totalJobs} completed
              </span>
              <span className="font-medium">{progressPercent}%</span>
            </div>
            <Progress value={progressPercent} className="h-3" />
            <div className="flex gap-4 text-xs text-muted-foreground">
              <span>Total size: {formatSize(backupStats.total_size || 0)}</span>
              <span>Manual: {jobStats.manual || 0}</span>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Collector Status</CardTitle>
          </CardHeader>
          <CardContent>
            {data.collectors.length === 0 ? (
              <p className="text-sm text-muted-foreground">No collectors configured</p>
            ) : (
              <div className="space-y-3">
                {data.collectors
                  .filter((c) => c.is_active)
                  .map((collector) => (
                    <div
                      key={collector.id}
                      className="flex items-center justify-between"
                    >
                      <div className="flex items-center gap-2">
                        <Radio
                          className={`h-3.5 w-3.5 ${
                            isOnline(collector.last_heartbeat_at)
                              ? "text-green-500"
                              : "text-red-500"
                          }`}
                        />
                        <span className="text-sm font-medium">
                          {collector.machine_name}
                        </span>
                      </div>
                      <div className="flex items-center gap-2">
                        <Badge
                          variant={collector.priority === 1 ? "default" : "outline"}
                          className="text-xs"
                        >
                          {collector.priority === 1
                            ? "Primary"
                            : `Fallback ${collector.priority - 1}`}
                        </Badge>
                        <Badge
                          variant={
                            isOnline(collector.last_heartbeat_at)
                              ? "default"
                              : "destructive"
                          }
                          className="text-xs"
                        >
                          {isOnline(collector.last_heartbeat_at) ? "Online" : "Offline"}
                        </Badge>
                      </div>
                    </div>
                  ))}
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
