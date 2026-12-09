"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ServiceForm } from "@/components/service-form";
import { HistoryTimeline } from "@/components/history-timeline";
import { deleteServiceAction } from "@/actions/services";
import { toast } from "sonner";
import { format } from "date-fns";
import {
  ArrowLeft,
  Pencil,
  Trash2,
  Globe,
  Server,
  Calendar,
  Hash,
  User,
} from "lucide-react";

interface Service {
  id: number;
  origin: string;
  godaddy_account_id: number | null;
  service_type: string;
  name: string;
  creation_date: string | null;
  expiry_date: string | null;
  deletion_date: string | null;
  customer_id: string | null;
  order_id: string | null;
  status: string;
  created_by: number;
  created_by_name: string;
  godaddy_account_name: string | null;
  created_at: string;
  updated_at: string;
}

interface HistoryEntry {
  id: number;
  field_changed: string;
  old_value: string | null;
  new_value: string | null;
  note: string | null;
  created_at: string;
  editor_name: string;
}

interface GodaddyAccount {
  id: number;
  account_name: string;
  email: string;
}

const statusVariantMap: Record<string, "default" | "secondary" | "destructive" | "outline"> = {
  active: "default",
  inactive: "secondary",
  suspended: "destructive",
  pending_delete: "destructive",
  expired: "outline",
};

export function ServiceDetailClient({
  service,
  history,
  godaddyAccounts,
  existingServiceTypes,
}: {
  service: Service;
  history: HistoryEntry[];
  godaddyAccounts: GodaddyAccount[];
  existingServiceTypes?: string[];
}) {
  const router = useRouter();
  const [deleting, setDeleting] = useState(false);

  async function handleDelete() {
    if (!confirm("Are you sure you want to delete this service?")) return;
    setDeleting(true);
    const result = await deleteServiceAction(service.id);
    if (result.error) {
      toast.error(result.error);
      setDeleting(false);
    } else {
      toast.success("Service deleted");
      router.push("/services");
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-4">
        <Button variant="ghost" size="sm" onClick={() => router.back()}>
          <ArrowLeft className="mr-2 h-4 w-4" /> Back
        </Button>
        <div className="flex-1">
          <h1 className="text-2xl font-bold tracking-tight">
            {service.name}
          </h1>
          <p className="text-muted-foreground">{service.service_type}</p>
        </div>
        <Badge variant={statusVariantMap[service.status] || "secondary"} className="text-sm">
          {service.status.replace("_", " ")}
        </Badge>
      </div>

      <Tabs defaultValue="details">
        <TabsList>
          <TabsTrigger value="details">Details</TabsTrigger>
          <TabsTrigger value="edit">
            <Pencil className="mr-1 h-3.5 w-3.5" /> Edit
          </TabsTrigger>
          <TabsTrigger value="history">
            History ({history.length})
          </TabsTrigger>
        </TabsList>

        <TabsContent value="details" className="mt-4">
          <Card>
            <CardHeader>
              <CardTitle>Service Information</CardTitle>
              <CardDescription>
                Full details about this service
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-6">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                <InfoItem
                  icon={<Globe className="h-4 w-4" />}
                  label="Origin"
                  value={
                    service.origin === "reseller_club"
                      ? "ResellerClub"
                      : `GoDaddy (${service.godaddy_account_name || "N/A"})`
                  }
                />
                <InfoItem
                  icon={<Server className="h-4 w-4" />}
                  label="Service Type"
                  value={service.service_type}
                />
                <InfoItem
                  icon={<Calendar className="h-4 w-4" />}
                  label="Creation Date"
                  value={
                    service.creation_date
                      ? format(new Date(service.creation_date), "MMM d, yyyy")
                      : "N/A"
                  }
                />
                <InfoItem
                  icon={<Calendar className="h-4 w-4" />}
                  label="Expiry Date"
                  value={
                    service.expiry_date
                      ? format(new Date(service.expiry_date), "MMM d, yyyy")
                      : "N/A"
                  }
                />
                <InfoItem
                  icon={<Calendar className="h-4 w-4" />}
                  label="Deletion Date"
                  value={
                    service.deletion_date
                      ? format(new Date(service.deletion_date), "MMM d, yyyy")
                      : "N/A"
                  }
                />
                <InfoItem
                  icon={<Hash className="h-4 w-4" />}
                  label="Customer ID"
                  value={service.customer_id || "N/A"}
                />
                <InfoItem
                  icon={<Hash className="h-4 w-4" />}
                  label="Order ID"
                  value={service.order_id || "N/A"}
                />
                <InfoItem
                  icon={<User className="h-4 w-4" />}
                  label="Created By"
                  value={service.created_by_name}
                />
                <InfoItem
                  icon={<Calendar className="h-4 w-4" />}
                  label="Last Updated"
                  value={format(
                    new Date(service.updated_at),
                    "MMM d, yyyy HH:mm"
                  )}
                />
              </div>
              <Separator />
              <div className="flex justify-end">
                <Button
                  variant="destructive"
                  size="sm"
                  onClick={handleDelete}
                  disabled={deleting}
                >
                  <Trash2 className="mr-2 h-4 w-4" />
                  {deleting ? "Deleting..." : "Delete Service"}
                </Button>
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="edit" className="mt-4">
          <ServiceForm
            service={service}
            godaddyAccounts={godaddyAccounts}
            existingServiceTypes={existingServiceTypes}
            mode="edit"
          />
        </TabsContent>

        <TabsContent value="history" className="mt-4">
          <Card>
            <CardHeader>
              <CardTitle>Edit History</CardTitle>
              <CardDescription>
                All changes made to this service
              </CardDescription>
            </CardHeader>
            <CardContent>
              <HistoryTimeline history={history} />
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  );
}

function InfoItem({
  icon,
  label,
  value,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
}) {
  return (
    <div className="flex items-start gap-3">
      <div className="mt-0.5 text-muted-foreground">{icon}</div>
      <div>
        <p className="text-sm text-muted-foreground">{label}</p>
        <p className="font-medium">{value}</p>
      </div>
    </div>
  );
}
