"use client";

import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { format, differenceInDays } from "date-fns";
import {
  Server,
  Activity,
  AlertTriangle,
  XCircle,
  ExternalLink,
  Clock,
} from "lucide-react";

interface Stats {
  total: number;
  active: number;
  expired: number;
  inactive: number;
  suspended: number;
  expiring_soon: number;
}

interface Service {
  id: number;
  origin: string;
  service_type: string;
  name: string;
  expiry_date: string | null;
  status: string;
  customer_id: string | null;
  created_by_name: string;
  godaddy_account_name: string | null;
}

export function DashboardClient({
  stats,
  expiringServices,
  threshold,
}: {
  stats: Stats;
  expiringServices: Service[];
  threshold: number;
}) {
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Dashboard</h1>
        <p className="text-muted-foreground">
          Overview of your deployed services
        </p>
      </div>

      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-4">
        <StatCard
          title="Total Services"
          value={stats.total}
          icon={<Server className="h-4 w-4 text-muted-foreground" />}
        />
        <StatCard
          title="Active"
          value={stats.active}
          icon={<Activity className="h-4 w-4 text-[#0d9488]" />}
          className="border-l-4 border-l-[#0d9488]"
        />
        <StatCard
          title="Expiring Soon"
          value={stats.expiring_soon}
          icon={<AlertTriangle className="h-4 w-4 text-[#f59e0b]" />}
          className="border-l-4 border-l-[#f59e0b]"
          subtitle={`Within ${threshold} days`}
        />
        <StatCard
          title="Expired"
          value={stats.expired}
          icon={<XCircle className="h-4 w-4 text-[#dc2626]" />}
          className="border-l-4 border-l-[#dc2626]"
        />
      </div>

      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <div>
              <CardTitle className="flex items-center gap-2">
                <Clock className="h-5 w-5" />
                Expiring Soon
              </CardTitle>
              <CardDescription>
                Services expiring within the next {threshold} days
              </CardDescription>
            </div>
            <Link
              href="/services?status=active"
              className="text-sm text-primary hover:underline"
            >
              View all services
            </Link>
          </div>
        </CardHeader>
        <CardContent>
          {expiringServices.length === 0 ? (
            <div className="py-8 text-center text-muted-foreground">
              No services expiring soon. All clear!
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Service</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead>Origin</TableHead>
                  <TableHead>Expiry Date</TableHead>
                  <TableHead>Days Left</TableHead>
                  <TableHead>Customer ID</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {expiringServices.map((svc) => {
                  const daysLeft = svc.expiry_date
                    ? differenceInDays(
                        new Date(svc.expiry_date),
                        new Date()
                      )
                    : null;

                  return (
                    <TableRow key={svc.id}>
                      <TableCell>
                        <Link
                          href={`/services/${svc.id}`}
                          className="font-medium hover:underline flex items-center gap-1"
                        >
                          {svc.name}
                          <ExternalLink className="h-3 w-3 text-muted-foreground" />
                        </Link>
                      </TableCell>
                      <TableCell>{svc.service_type}</TableCell>
                      <TableCell>
                        <Badge variant="outline">
                          {svc.origin === "reseller_club"
                            ? "ResellerClub"
                            : "GoDaddy"}
                        </Badge>
                      </TableCell>
                      <TableCell>
                        {svc.expiry_date
                          ? format(new Date(svc.expiry_date), "MMM d, yyyy")
                          : "N/A"}
                      </TableCell>
                      <TableCell>
                        {daysLeft !== null && (
                          <Badge
                            variant={
                              daysLeft <= 7
                                ? "destructive"
                                : daysLeft <= 15
                                  ? "secondary"
                                  : "outline"
                            }
                          >
                            {daysLeft <= 0
                              ? "Expired"
                              : `${daysLeft} days`}
                          </Badge>
                        )}
                      </TableCell>
                      <TableCell>{svc.customer_id || "N/A"}</TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function StatCard({
  title,
  value,
  icon,
  subtitle,
  className,
}: {
  title: string;
  value: number;
  icon: React.ReactNode;
  subtitle?: string;
  className?: string;
}) {
  return (
    <Card className={className}>
      <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
        <CardTitle className="text-sm font-medium">{title}</CardTitle>
        {icon}
      </CardHeader>
      <CardContent>
        <div className="text-2xl font-bold">{value ?? 0}</div>
        {subtitle && (
          <p className="text-xs text-muted-foreground">{subtitle}</p>
        )}
      </CardContent>
    </Card>
  );
}
