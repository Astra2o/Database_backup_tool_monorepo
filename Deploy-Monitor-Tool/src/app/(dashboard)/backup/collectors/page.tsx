import { getCollectors } from "@/lib/queries/collectors";
import { getBackupSettings } from "@/lib/queries/settings";
import { readConnectorInstallerStatus } from "@/lib/connector-installer";
import { CollectorsClient } from "./collectors-client";

export const dynamic = "force-dynamic";

export default async function BackupCollectorsPage() {
  const collectors = await getCollectors();
  const settings = await getBackupSettings();
  // Surface whether the Windows connector installer is uploaded so
  // the client can render the Download Connector button in either
  // an enabled (link to /downloads/connector) or "upload one in
  // Settings → Connector Installer" disabled state without a second
  // round-trip.
  const installer = await readConnectorInstallerStatus();

  return (
    <CollectorsClient
      collectors={JSON.parse(JSON.stringify(collectors))}
      maxCollectors={settings.backup_max_collectors}
      installerAvailable={installer.installed}
      installerFilename={installer.manifest?.original_filename ?? null}
    />
  );
}
