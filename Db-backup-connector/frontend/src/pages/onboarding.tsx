import { useState } from "react";
import { HardDrive, KeyRound, Globe2, Server } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api } from "@/lib/api";
import { useToast } from "@/components/ui/toaster";

interface Props {
  defaultMonitoolUrl?: string;
  defaultMachineName?: string;
  onRegistered: () => void;
}

export function Onboarding({ defaultMonitoolUrl, defaultMachineName, onRegistered }: Props) {
  const [monitoolUrl, setMonitoolUrl] = useState(defaultMonitoolUrl ?? "");
  const [activationKey, setActivationKey] = useState("");
  const [machineName, setMachineName] = useState(defaultMachineName ?? "");
  const [busy, setBusy] = useState(false);
  const { push } = useToast();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await api.Register({
        monitoolUrl: monitoolUrl.trim(),
        activationKey: activationKey.trim(),
        machineName: machineName.trim(),
      });
      push({
        level: "success",
        title: "Connector registered",
        body: `Collector ID: ${res.collectorId.slice(0, 8)}…`,
      });
      onRegistered();
    } catch (err) {
      push({
        level: "error",
        title: "Registration failed",
        body: String((err as Error).message ?? err),
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid min-h-screen place-items-center bg-background p-6">
      <div className="w-full max-w-2xl">
        <div className="mb-8 flex items-center gap-3">
          <div className="grid h-12 w-12 place-items-center rounded-xl bg-primary/10 text-primary">
            <HardDrive className="h-6 w-6" />
          </div>
          <div>
            <h1 className="text-2xl font-semibold">EK Backup Connector</h1>
            <p className="text-sm text-muted-foreground">
              Connect this PC to Monitool to receive and store backups.
            </p>
          </div>
        </div>

        <Card>
          <CardHeader>
            <CardTitle>Register this connector</CardTitle>
            <CardDescription>
              An admin can generate an activation key in Monitool under
              Backups → Connectors → Generate Key.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleSubmit} className="grid gap-5">
              <div className="grid gap-2">
                <Label htmlFor="url" className="flex items-center gap-1.5">
                  <Globe2 className="h-3.5 w-3.5" /> Monitool URL
                </Label>
                <Input
                  id="url"
                  required
                  type="url"
                  placeholder="https://monitool.example.com"
                  value={monitoolUrl}
                  onChange={(e) => setMonitoolUrl(e.target.value)}
                />
                <p className="text-xs text-muted-foreground">
                  Use HTTPS. Self-signed certificates can be pinned in Settings later.
                </p>
              </div>

              <div className="grid gap-2">
                <Label htmlFor="key" className="flex items-center gap-1.5">
                  <KeyRound className="h-3.5 w-3.5" /> Activation key
                </Label>
                <Input
                  id="key"
                  required
                  spellCheck={false}
                  placeholder="COL-A1B2-C3D4-E5F6"
                  value={activationKey}
                  onChange={(e) => setActivationKey(e.target.value)}
                />
              </div>

              <div className="grid gap-2">
                <Label htmlFor="machine" className="flex items-center gap-1.5">
                  <Server className="h-3.5 w-3.5" /> Machine name
                </Label>
                <Input
                  id="machine"
                  required
                  value={machineName}
                  onChange={(e) => setMachineName(e.target.value)}
                  placeholder="office-pc-01"
                />
                <p className="text-xs text-muted-foreground">
                  Shown on the Monitool dashboard so admins can identify this PC.
                </p>
              </div>

              <Button type="submit" disabled={busy} className="mt-2">
                {busy ? "Registering…" : "Register connector"}
              </Button>
            </form>
          </CardContent>
        </Card>

        <p className="mt-6 text-center text-xs text-muted-foreground">
          Credentials are stored encrypted using the Windows Data Protection
          API (current user only).
        </p>
      </div>
    </div>
  );
}
