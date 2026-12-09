import { getBackupsWithConnectorDownloads } from "@/lib/queries/backups";
import { BackupsClient } from "./backups-client";

export const dynamic = "force-dynamic";

export default async function BackupsPage() {
  const backups = await getBackupsWithConnectorDownloads();

  return <BackupsClient backups={JSON.parse(JSON.stringify(backups))} />;
}
