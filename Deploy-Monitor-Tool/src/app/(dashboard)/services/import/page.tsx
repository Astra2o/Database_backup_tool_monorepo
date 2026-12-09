"use client";

import { useState, useRef } from "react";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { importResellerDataAction } from "@/actions/import";
import { toast } from "sonner";
import { Upload, FileJson, CheckCircle2, AlertCircle } from "lucide-react";

interface ImportResult {
  total: number;
  created: number;
  updated: number;
  skipped: number;
  errors: string[];
}

export default function ImportPage() {
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  async function handleFileUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;

    setFileName(file.name);
    setResult(null);
    setLoading(true);

    try {
      const text = await file.text();
      const res = await importResellerDataAction(text);

      if (res.error) {
        toast.error(res.error);
      } else if (res.summary) {
        setResult(res.summary);
        toast.success(
          `Imported ${res.summary.created} new, updated ${res.summary.updated}`
        );
      }
    } catch {
      toast.error("Failed to read file");
    }

    setLoading(false);
  }

  return (
    <div className="max-w-2xl mx-auto space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Import Data</h1>
        <p className="text-muted-foreground">
          Import services from a ResellerClub JSON export file
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Upload ResellerClub JSON</CardTitle>
          <CardDescription>
            Select your exported JSON file. Existing services (matched by order
            ID) will be updated; new ones will be created.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div
            className="border-2 border-dashed rounded-lg p-8 text-center cursor-pointer hover:border-primary/50 transition-colors"
            onClick={() => fileRef.current?.click()}
          >
            <input
              ref={fileRef}
              type="file"
              accept=".json"
              className="hidden"
              onChange={handleFileUpload}
            />
            {loading ? (
              <div className="space-y-2">
                <div className="animate-spin mx-auto h-8 w-8 border-2 border-primary border-t-transparent rounded-full" />
                <p className="text-sm text-muted-foreground">Importing...</p>
              </div>
            ) : fileName ? (
              <div className="space-y-2">
                <FileJson className="mx-auto h-8 w-8 text-primary" />
                <p className="font-medium">{fileName}</p>
                <p className="text-xs text-muted-foreground">
                  Click to upload a different file
                </p>
              </div>
            ) : (
              <div className="space-y-2">
                <Upload className="mx-auto h-8 w-8 text-muted-foreground" />
                <p className="font-medium">Click to select JSON file</p>
                <p className="text-xs text-muted-foreground">
                  Supports the ResellerClub export format
                </p>
              </div>
            )}
          </div>

          {result && (
            <Card className="bg-muted/50">
              <CardContent className="pt-6">
                <div className="space-y-3">
                  <div className="flex items-center gap-2">
                    <CheckCircle2 className="h-5 w-5 text-green-600" />
                    <span className="font-medium">Import Complete</span>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    <StatBadge label="Total" value={result.total} />
                    <StatBadge
                      label="Created"
                      value={result.created}
                      variant="default"
                    />
                    <StatBadge label="Updated" value={result.updated} variant="secondary" />
                    <StatBadge
                      label="Skipped"
                      value={result.skipped}
                      variant="outline"
                    />
                  </div>
                  {result.errors.length > 0 && (
                    <div className="space-y-1">
                      <div className="flex items-center gap-1 text-sm text-destructive">
                        <AlertCircle className="h-3.5 w-3.5" />
                        <span>Errors:</span>
                      </div>
                      {result.errors.map((err, i) => (
                        <p key={i} className="text-xs text-muted-foreground">
                          {err}
                        </p>
                      ))}
                    </div>
                  )}
                </div>
              </CardContent>
            </Card>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Expected JSON Format</CardTitle>
        </CardHeader>
        <CardContent>
          <pre className="text-xs bg-muted p-4 rounded-md overflow-x-auto">
{`[
  {
    "order_id": "124842752",
    "domain_name": "example.com",
    "product": "Domain Registration",
    "expiry_date": "Mar 17, 2027",
    "customer_id": "15663524",
    "status": "active"
  }
]`}
          </pre>
        </CardContent>
      </Card>
    </div>
  );
}

function StatBadge({
  label,
  value,
  variant = "outline",
}: {
  label: string;
  value: number;
  variant?: "default" | "secondary" | "destructive" | "outline";
}) {
  return (
    <div className="text-center space-y-1">
      <Badge variant={variant} className="text-lg px-3 py-1">
        {value}
      </Badge>
      <p className="text-xs text-muted-foreground">{label}</p>
    </div>
  );
}
