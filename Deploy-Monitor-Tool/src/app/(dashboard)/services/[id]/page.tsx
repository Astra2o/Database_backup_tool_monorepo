import { notFound } from "next/navigation";
import { getServiceById, getDistinctServiceTypes } from "@/lib/queries/services";
import { getServiceHistory } from "@/lib/queries/history";
import { getAllGodaddyAccounts } from "@/lib/queries/godaddy-accounts";
import { ServiceDetailClient } from "./service-detail-client";

export const dynamic = "force-dynamic";

export default async function ServiceDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const serviceId = parseInt(id);
  if (isNaN(serviceId)) notFound();

  const [service, history, godaddyAccounts, dbServiceTypes] = await Promise.all([
    getServiceById(serviceId),
    getServiceHistory(serviceId),
    getAllGodaddyAccounts(),
    getDistinctServiceTypes(),
  ]);

  if (!service) notFound();

  return (
    <ServiceDetailClient
      service={JSON.parse(JSON.stringify(service))}
      history={JSON.parse(JSON.stringify(history))}
      godaddyAccounts={JSON.parse(JSON.stringify(godaddyAccounts))}
      existingServiceTypes={dbServiceTypes}
    />
  );
}
