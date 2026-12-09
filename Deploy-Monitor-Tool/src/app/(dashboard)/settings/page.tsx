import { auth } from "@/lib/auth";
import { redirect } from "next/navigation";
import {
  getAllSettings,
  getBackupZipPassword,
  getBackupZipPasswordHistoryWithNames,
} from "@/lib/queries/settings";
import { SettingsClient } from "./settings-client";

export const dynamic = "force-dynamic";

export default async function SettingsPage() {
  const session = await auth();
  if (!session || session.user.role !== "admin") {
    redirect("/");
  }

  const settings = await getAllSettings();

  const settingsMap: Record<string, string> = {};
  for (const s of settings) {
    settingsMap[s.setting_key] = s.value;
  }

  // The two backup-zip-password entries live in `settings` as
  // ciphertext / JSON, so they're already in `settingsMap` — but the
  // UI needs the decrypted plaintext. Decrypt server-side (admin-only
  // route, same trust boundary as engine passwords) and forward as
  // dedicated props instead of leaking the raw rows to the client.
  const zipPassword = await getBackupZipPassword();
  const zipPasswordHistory = await getBackupZipPasswordHistoryWithNames();

  // Strip the raw ciphertext rows so the client never gets a copy.
  delete settingsMap.backup_zip_password_encrypted;
  delete settingsMap.backup_zip_password_history;

  return (
    <div className="max-w-6xl mx-auto space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Settings</h1>
        <p className="text-muted-foreground">
          Configure notification thresholds, backup schedule, pipeline limits
          and alert routing.
        </p>
      </div>
      <SettingsClient
        settings={settingsMap}
        zipPassword={zipPassword}
        zipPasswordHistory={zipPasswordHistory}
      />
    </div>
  );
}
