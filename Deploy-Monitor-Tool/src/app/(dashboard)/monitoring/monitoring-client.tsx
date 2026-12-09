"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  createMonitoredSiteAction,
  updateMonitoredSiteAction,
  toggleSiteStatusAction,
  deleteMonitoredSiteAction,
  addMonitorEmailAction,
  deleteMonitorEmailAction,
} from "@/actions/monitoring";
import { toast } from "sonner";
import { format } from "date-fns";
import {
  Plus,
  Pencil,
  Trash2,
  Pause,
  Play,
  Globe,
  CircleCheck,
  CircleX,
  Activity,
  Mail,
  AlertTriangle,
  Clock,
} from "lucide-react";

interface Site {
  id: number;
  url: string;
  keyword: string;
  status: "active" | "paused";
  is_down: boolean;
  consecutive_failures: number;
  last_checked: string | null;
  last_response_time: number | null;
  created_by_name: string;
  created_at: string;
}

interface Stats {
  total: number;
  active: number;
  down: number;
  up: number;
  paused: number;
}

interface MonitorEmail {
  id: number;
  email: string;
  created_at: string;
}

interface Alert {
  id: number;
  site_id: number;
  type: "down" | "recovery";
  message: string;
  email_sent: boolean;
  created_at: string;
  site_url: string;
}

export function MonitoringClient({
  sites,
  stats,
  emails,
  alerts,
}: {
  sites: Site[];
  stats: Stats;
  emails: MonitorEmail[];
  alerts: Alert[];
}) {
  const [addSiteOpen, setAddSiteOpen] = useState(false);
  const [editSite, setEditSite] = useState<Site | null>(null);
  const [addEmailOpen, setAddEmailOpen] = useState(false);
  const [loading, setLoading] = useState(false);

  async function handleAddSite(formData: FormData) {
    setLoading(true);
    const result = await createMonitoredSiteAction(formData);
    setLoading(false);
    if (result.error) {
      toast.error(result.error);
    } else {
      toast.success("Site added for monitoring");
      setAddSiteOpen(false);
    }
  }

  async function handleEditSite(formData: FormData) {
    if (!editSite) return;
    setLoading(true);
    const result = await updateMonitoredSiteAction(editSite.id, formData);
    setLoading(false);
    if (result.error) {
      toast.error(result.error);
    } else {
      toast.success("Site updated");
      setEditSite(null);
    }
  }

  async function handleToggleStatus(site: Site) {
    const result = await toggleSiteStatusAction(site.id, site.status);
    if (result.error) toast.error(result.error);
    else toast.success(site.status === "active" ? "Monitoring paused" : "Monitoring resumed");
  }

  async function handleDeleteSite(id: number) {
    if (!confirm("Delete this monitored site and its alert history?")) return;
    const result = await deleteMonitoredSiteAction(id);
    if (result.error) toast.error(result.error);
    else toast.success("Site removed");
  }

  async function handleAddEmail(formData: FormData) {
    setLoading(true);
    const result = await addMonitorEmailAction(formData);
    setLoading(false);
    if (result.error) {
      toast.error(result.error);
    } else {
      toast.success("Email added");
      setAddEmailOpen(false);
    }
  }

  async function handleDeleteEmail(id: number) {
    const result = await deleteMonitorEmailAction(id);
    if (result.error) toast.error(result.error);
    else toast.success("Email removed");
  }

  return (
    <>
      <div className="grid gap-4 md:grid-cols-4">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Total Sites</CardTitle>
            <Globe className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{stats.total ?? 0}</div>
          </CardContent>
        </Card>
        <Card className="border-l-4 border-l-[#0d9488]">
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Online</CardTitle>
            <CircleCheck className="h-4 w-4 text-[#0d9488]" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{stats.up ?? 0}</div>
          </CardContent>
        </Card>
        <Card className="border-l-4 border-l-[#dc2626]">
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Down</CardTitle>
            <CircleX className="h-4 w-4 text-[#dc2626]" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{stats.down ?? 0}</div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Paused</CardTitle>
            <Pause className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{stats.paused ?? 0}</div>
          </CardContent>
        </Card>
      </div>

      <Tabs defaultValue="sites">
        <TabsList>
          <TabsTrigger value="sites">
            <Activity className="mr-1.5 h-3.5 w-3.5" /> Sites ({sites.length})
          </TabsTrigger>
          <TabsTrigger value="emails">
            <Mail className="mr-1.5 h-3.5 w-3.5" /> Alert Emails ({emails.length})
          </TabsTrigger>
          <TabsTrigger value="alerts">
            <AlertTriangle className="mr-1.5 h-3.5 w-3.5" /> Alert History
          </TabsTrigger>
        </TabsList>

        {/* Sites Tab */}
        <TabsContent value="sites" className="mt-4 space-y-4">
          <div className="flex justify-end">
            <Dialog open={addSiteOpen} onOpenChange={setAddSiteOpen}>
              <DialogTrigger render={<Button />}>
                <Plus className="mr-2 h-4 w-4" /> Add Site
              </DialogTrigger>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>Add Site to Monitor</DialogTitle>
                  <DialogDescription>
                    Enter the URL and a keyword that must be present on the page
                  </DialogDescription>
                </DialogHeader>
                <form action={handleAddSite} className="space-y-4">
                  <div className="space-y-2">
                    <Label htmlFor="url">URL</Label>
                    <Input id="url" name="url" type="url" placeholder="https://example.com" required />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="keyword">Keyword</Label>
                    <Input id="keyword" name="keyword" placeholder="Text to look for on the page" required />
                    <p className="text-xs text-muted-foreground">
                      The monitor will fetch this URL and check if this keyword exists in the HTML.
                      If the keyword is missing, the site is marked as down.
                    </p>
                  </div>
                  <Button type="submit" className="w-full" disabled={loading}>
                    {loading ? "Adding..." : "Add Site"}
                  </Button>
                </form>
              </DialogContent>
            </Dialog>
          </div>

          <div className="rounded-md border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Status</TableHead>
                  <TableHead>URL</TableHead>
                  <TableHead>Keyword</TableHead>
                  <TableHead>Last Checked</TableHead>
                  <TableHead>Response</TableHead>
                  <TableHead>Added By</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {sites.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={7} className="h-24 text-center">
                      No sites being monitored. Add one to get started.
                    </TableCell>
                  </TableRow>
                ) : (
                  sites.map((site) => (
                    <TableRow key={site.id}>
                      <TableCell>
                        {site.status === "paused" ? (
                          <Badge variant="secondary">Paused</Badge>
                        ) : site.is_down ? (
                          <Badge variant="destructive">Down</Badge>
                        ) : (
                          <Badge variant="default">Online</Badge>
                        )}
                      </TableCell>
                      <TableCell className="font-medium max-w-[250px] truncate">
                        <a
                          href={site.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="hover:underline text-primary"
                        >
                          {site.url}
                        </a>
                      </TableCell>
                      <TableCell>
                        <code className="text-xs bg-muted px-1.5 py-0.5 rounded">
                          {site.keyword}
                        </code>
                      </TableCell>
                      <TableCell>
                        {site.last_checked ? (
                          <span className="flex items-center gap-1 text-sm">
                            <Clock className="h-3 w-3 text-muted-foreground" />
                            {format(new Date(site.last_checked), "MMM d, HH:mm")}
                          </span>
                        ) : (
                          <span className="text-muted-foreground">Never</span>
                        )}
                      </TableCell>
                      <TableCell>
                        {site.last_response_time != null ? (
                          <span className={site.last_response_time > 5000 ? "text-amber-600 font-medium" : ""}>
                            {site.last_response_time}ms
                          </span>
                        ) : (
                          "—"
                        )}
                      </TableCell>
                      <TableCell>{site.created_by_name}</TableCell>
                      <TableCell className="text-right">
                        <div className="flex justify-end gap-1">
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => handleToggleStatus(site)}
                            title={site.status === "active" ? "Pause" : "Resume"}
                          >
                            {site.status === "active" ? (
                              <Pause className="h-3.5 w-3.5" />
                            ) : (
                              <Play className="h-3.5 w-3.5" />
                            )}
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => setEditSite(site)}
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            variant="destructive"
                            size="sm"
                            onClick={() => handleDeleteSite(site.id)}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
        </TabsContent>

        {/* Alert Emails Tab */}
        <TabsContent value="emails" className="mt-4 space-y-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Alert Recipients</CardTitle>
              <CardDescription>
                These email addresses receive down/recovery alerts for monitored sites.
                This is separate from the service expiry notification emails.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex justify-end">
                <Dialog open={addEmailOpen} onOpenChange={setAddEmailOpen}>
                  <DialogTrigger render={<Button size="sm" />}>
                    <Plus className="mr-2 h-4 w-4" /> Add Email
                  </DialogTrigger>
                  <DialogContent>
                    <DialogHeader>
                      <DialogTitle>Add Alert Email</DialogTitle>
                      <DialogDescription>
                        This email will receive monitoring alerts
                      </DialogDescription>
                    </DialogHeader>
                    <form action={handleAddEmail} className="space-y-4">
                      <div className="space-y-2">
                        <Label htmlFor="alert_email">Email Address</Label>
                        <Input id="alert_email" name="email" type="email" required />
                      </div>
                      <Button type="submit" className="w-full" disabled={loading}>
                        {loading ? "Adding..." : "Add Email"}
                      </Button>
                    </form>
                  </DialogContent>
                </Dialog>
              </div>
              <div className="rounded-md border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Email</TableHead>
                      <TableHead>Added</TableHead>
                      <TableHead className="text-right">Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {emails.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={3} className="h-16 text-center">
                          No alert emails configured. Add one to receive monitoring alerts.
                        </TableCell>
                      </TableRow>
                    ) : (
                      emails.map((em) => (
                        <TableRow key={em.id}>
                          <TableCell className="font-medium">{em.email}</TableCell>
                          <TableCell>{format(new Date(em.created_at), "MMM d, yyyy")}</TableCell>
                          <TableCell className="text-right">
                            <Button
                              variant="destructive"
                              size="sm"
                              onClick={() => handleDeleteEmail(em.id)}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          </TableCell>
                        </TableRow>
                      ))
                    )}
                  </TableBody>
                </Table>
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        {/* Alert History Tab */}
        <TabsContent value="alerts" className="mt-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Recent Alerts</CardTitle>
              <CardDescription>Last 50 down and recovery alerts</CardDescription>
            </CardHeader>
            <CardContent>
              {alerts.length === 0 ? (
                <div className="py-8 text-center text-muted-foreground">
                  No alerts yet
                </div>
              ) : (
                <div className="rounded-md border">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Type</TableHead>
                        <TableHead>Site</TableHead>
                        <TableHead>Message</TableHead>
                        <TableHead>Email Sent</TableHead>
                        <TableHead>Time</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {alerts.map((alert) => (
                        <TableRow key={alert.id}>
                          <TableCell>
                            <Badge variant={alert.type === "down" ? "destructive" : "default"}>
                              {alert.type === "down" ? "Down" : "Recovery"}
                            </Badge>
                          </TableCell>
                          <TableCell className="font-medium max-w-[200px] truncate">
                            {alert.site_url || "Deleted site"}
                          </TableCell>
                          <TableCell className="max-w-[300px] truncate text-sm">
                            {alert.message}
                          </TableCell>
                          <TableCell>
                            {alert.email_sent ? (
                              <Badge variant="outline">Sent</Badge>
                            ) : (
                              <Badge variant="secondary">No</Badge>
                            )}
                          </TableCell>
                          <TableCell className="text-sm">
                            {format(new Date(alert.created_at), "MMM d, HH:mm")}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      {/* Edit Site Dialog */}
      <Dialog open={!!editSite} onOpenChange={(open) => !open && setEditSite(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Edit Monitored Site</DialogTitle>
            <DialogDescription>Update the URL or keyword</DialogDescription>
          </DialogHeader>
          {editSite && (
            <form action={handleEditSite} className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="edit_url">URL</Label>
                <Input id="edit_url" name="url" type="url" defaultValue={editSite.url} required />
              </div>
              <div className="space-y-2">
                <Label htmlFor="edit_keyword">Keyword</Label>
                <Input id="edit_keyword" name="keyword" defaultValue={editSite.keyword} required />
              </div>
              <Button type="submit" className="w-full" disabled={loading}>
                {loading ? "Updating..." : "Update Site"}
              </Button>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
