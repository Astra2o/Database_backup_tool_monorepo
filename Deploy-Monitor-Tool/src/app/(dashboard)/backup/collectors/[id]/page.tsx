import { notFound } from "next/navigation";
import { getCollectorById } from "@/lib/queries/collectors";
import {
  getInventoryForCollector,
  getActiveServersForInventory,
  countInventoryRowsForCollector,
} from "@/lib/queries/connector-inventory";
import { CollectorDetailClient } from "./collector-detail-client";

export const dynamic = "force-dynamic";

export default async function CollectorDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const collectorDbId = parseInt(id);
  if (Number.isNaN(collectorDbId)) notFound();

  const collector = await getCollectorById(collectorDbId);
  if (!collector) notFound();

  const [inventory, servers, storedCount] = await Promise.all([
    getInventoryForCollector(collectorDbId),
    getActiveServersForInventory(),
    countInventoryRowsForCollector(collectorDbId),
  ]);

  return (
    <CollectorDetailClient
      collector={JSON.parse(JSON.stringify(collector))}
      inventory={JSON.parse(JSON.stringify(inventory))}
      servers={JSON.parse(JSON.stringify(servers))}
      storedCount={storedCount}
    />
  );
}
