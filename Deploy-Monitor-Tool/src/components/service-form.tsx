"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { createServiceAction, updateServiceAction } from "@/actions/services";
import { createGodaddyAccountAction } from "@/actions/godaddy-accounts";
import { toast } from "sonner";
import { Plus } from "lucide-react";

interface GodaddyAccount {
  id: number;
  account_name: string;
  email: string;
}

interface ServiceData {
  id?: number;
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
}

const SERVICE_TYPES = [
  "Domain Registration",
  "Business Email",
  "SSL Certificate",
  "VPS Linux KVM (India)",
  "VPS Linux KVM (USA)",
  "Single Domain Linux Hosting (USA-TX)",
  "Single Domain Linux Hosting (India)",
  "Multi Domain Linux Hosting (USA-TX)",
  "Reseller Linux Hosting (India)",
  "Reseller Linux Hosting (USA)",
  "Block Storage US",
  "Shared Hosting by Hostgator",
];

const STATUS_OPTIONS = [
  { value: "active", label: "Active" },
  { value: "inactive", label: "Inactive" },
  { value: "suspended", label: "Suspended" },
  { value: "pending_delete", label: "Pending Delete" },
  { value: "expired", label: "Expired" },
];

export function ServiceForm({
  service,
  godaddyAccounts: initialAccounts,
  existingServiceTypes = [],
  mode = "create",
}: {
  service?: ServiceData;
  godaddyAccounts: GodaddyAccount[];
  existingServiceTypes?: string[];
  mode?: "create" | "edit";
}) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [origin, setOrigin] = useState(service?.origin || "reseller_club");
  const [godaddyAccounts, setGodaddyAccounts] = useState(initialAccounts);
  const [addAccountOpen, setAddAccountOpen] = useState(false);
  const [addingAccount, setAddingAccount] = useState(false);
  const [useCustomType, setUseCustomType] = useState(false);
  const [customType, setCustomType] = useState("");
  const [selectedType, setSelectedType] = useState(service?.service_type || "");

  const allServiceTypes = [
    ...new Set([...SERVICE_TYPES, ...existingServiceTypes]),
  ].sort();

  const isCustomExistingType =
    service?.service_type && !allServiceTypes.includes(service.service_type);

  async function handleSubmit(formData: FormData) {
    if (useCustomType || isCustomExistingType) {
      formData.set("service_type", customType || service?.service_type || "");
    }

    setLoading(true);

    let result;
    if (mode === "edit" && service?.id) {
      result = await updateServiceAction(service.id, formData);
    } else {
      result = await createServiceAction(formData);
    }

    setLoading(false);

    if (result.error) {
      toast.error(result.error);
    } else {
      toast.success(
        mode === "edit"
          ? "Service updated successfully"
          : "Service created successfully"
      );
      router.push("/services");
    }
  }

  async function handleAddAccount(formData: FormData) {
    setAddingAccount(true);
    const result = await createGodaddyAccountAction(formData);
    setAddingAccount(false);

    if (result.error) {
      toast.error(result.error);
    } else {
      toast.success("GoDaddy account added");
      setAddAccountOpen(false);
      router.refresh();
    }
  }

  function formatDate(dateVal: string | null | undefined) {
    if (!dateVal) return "";
    try {
      const d = new Date(dateVal);
      return d.toISOString().split("T")[0];
    } catch {
      return "";
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>
          {mode === "edit" ? "Edit Service" : "Add New Service"}
        </CardTitle>
        <CardDescription>
          {mode === "edit"
            ? "Update the service details below"
            : "Fill in the details for the new service"}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form action={handleSubmit} className="space-y-6">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {/* Origin */}
            <div className="space-y-2">
              <Label htmlFor="origin">Origin</Label>
              <Select
                name="origin"
                defaultValue={origin}
                onValueChange={(v) => setOrigin(String(v))}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="reseller_club">ResellerClub</SelectItem>
                  <SelectItem value="godaddy">GoDaddy</SelectItem>
                </SelectContent>
              </Select>
            </div>

            {/* GoDaddy Account + inline add */}
            {origin === "godaddy" && (
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <Label htmlFor="godaddy_account_id">GoDaddy Account</Label>
                  <Dialog open={addAccountOpen} onOpenChange={setAddAccountOpen}>
                    <DialogTrigger
                      render={
                        <Button variant="ghost" size="sm" className="h-auto py-0.5 px-1.5 text-xs text-primary" />
                      }
                    >
                      <Plus className="h-3 w-3 mr-1" />
                      Add new
                    </DialogTrigger>
                    <DialogContent>
                      <DialogHeader>
                        <DialogTitle>Add GoDaddy Account</DialogTitle>
                        <DialogDescription>
                          Add a new GoDaddy delegate access account
                        </DialogDescription>
                      </DialogHeader>
                      <form action={handleAddAccount} className="space-y-4">
                        <div className="space-y-2">
                          <Label htmlFor="new_account_name">Account Name</Label>
                          <Input
                            id="new_account_name"
                            name="account_name"
                            placeholder="e.g. Client X GoDaddy"
                            required
                          />
                        </div>
                        <div className="space-y-2">
                          <Label htmlFor="new_account_email">Email</Label>
                          <Input
                            id="new_account_email"
                            name="email"
                            type="email"
                            placeholder="delegate@example.com"
                            required
                          />
                        </div>
                        <Button type="submit" className="w-full" disabled={addingAccount}>
                          {addingAccount ? "Adding..." : "Add Account"}
                        </Button>
                      </form>
                    </DialogContent>
                  </Dialog>
                </div>
                {godaddyAccounts.length === 0 ? (
                  <p className="text-sm text-muted-foreground border border-dashed rounded-lg p-3 text-center">
                    No GoDaddy accounts yet. Click &ldquo;Add new&rdquo; above to create one.
                  </p>
                ) : (
                  <Select
                    name="godaddy_account_id"
                    defaultValue={
                      service?.godaddy_account_id
                        ? String(service.godaddy_account_id)
                        : undefined
                    }
                  >
                    <SelectTrigger>
                      <SelectValue placeholder="Select account" />
                    </SelectTrigger>
                    <SelectContent>
                      {godaddyAccounts.map((acc) => (
                        <SelectItem key={acc.id} value={String(acc.id)}>
                          {acc.account_name} ({acc.email})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </div>
            )}

            {/* Service Type with custom option */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <Label htmlFor="service_type">Service Type</Label>
                <button
                  type="button"
                  className="text-xs text-primary hover:underline"
                  onClick={() => {
                    setUseCustomType(!useCustomType);
                    if (!useCustomType) setCustomType("");
                  }}
                >
                  {useCustomType ? "Pick from list" : "Custom type"}
                </button>
              </div>
              {useCustomType || isCustomExistingType ? (
                <Input
                  name="service_type"
                  placeholder="Enter custom service type..."
                  value={customType || (isCustomExistingType ? service?.service_type : "")}
                  onChange={(e) => setCustomType(e.target.value)}
                  required
                />
              ) : (
                <Select
                  name="service_type"
                  defaultValue={service?.service_type || undefined}
                  onValueChange={(v) => setSelectedType(String(v))}
                >
                  <SelectTrigger>
                    <SelectValue placeholder="Select type" />
                  </SelectTrigger>
                  <SelectContent>
                    {allServiceTypes.map((t) => (
                      <SelectItem key={t} value={t}>
                        {t}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </div>

            <div className="space-y-2">
              <Label htmlFor="name">Name / Domain</Label>
              <Input
                id="name"
                name="name"
                defaultValue={service?.name || ""}
                required
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="creation_date">Creation Date</Label>
              <Input
                id="creation_date"
                name="creation_date"
                type="date"
                defaultValue={formatDate(service?.creation_date)}
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="expiry_date">Expiry Date</Label>
              <Input
                id="expiry_date"
                name="expiry_date"
                type="date"
                defaultValue={formatDate(service?.expiry_date)}
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="deletion_date">Deletion Date</Label>
              <Input
                id="deletion_date"
                name="deletion_date"
                type="date"
                defaultValue={formatDate(service?.deletion_date)}
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="customer_id">Customer ID / Reference</Label>
              <Input
                id="customer_id"
                name="customer_id"
                defaultValue={service?.customer_id || ""}
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="order_id">Order ID</Label>
              <Input
                id="order_id"
                name="order_id"
                defaultValue={service?.order_id || ""}
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="status">Status</Label>
              <Select
                name="status"
                defaultValue={service?.status || "active"}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {STATUS_OPTIONS.map((s) => (
                    <SelectItem key={s.value} value={s.value}>
                      {s.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          {mode === "edit" && (
            <div className="space-y-2">
              <Label htmlFor="edit_note">Edit Note (reason for change)</Label>
              <Textarea
                id="edit_note"
                name="edit_note"
                placeholder="Describe what you changed and why..."
                rows={3}
              />
            </div>
          )}

          <div className="flex gap-3">
            <Button type="submit" disabled={loading}>
              {loading
                ? mode === "edit"
                  ? "Updating..."
                  : "Creating..."
                : mode === "edit"
                  ? "Update Service"
                  : "Create Service"}
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => router.back()}
            >
              Cancel
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
