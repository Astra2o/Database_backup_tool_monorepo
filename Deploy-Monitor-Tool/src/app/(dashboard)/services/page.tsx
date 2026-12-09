import { getServices, getDistinctServiceTypes, getDistinctCustomerIds } from "@/lib/queries/services";
import { ServicesClient } from "./services-client";

export const dynamic = "force-dynamic";

interface SearchParams {
  origin?: string;
  status?: string;
  serviceType?: string;
  search?: string;
  customerId?: string;
}

export default async function ServicesPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const params = await searchParams;

  const services = await getServices({
    origin: params.origin,
    status: params.status,
    serviceType: params.serviceType,
    search: params.search,
    customerId: params.customerId,
  });

  const serviceTypes = await getDistinctServiceTypes();
  const customerIds = await getDistinctCustomerIds();

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Services</h1>
        <p className="text-muted-foreground">
          Manage all your deployed services and domains
        </p>
      </div>
      <ServicesClient
        services={JSON.parse(JSON.stringify(services))}
        serviceTypes={serviceTypes}
        customerIds={customerIds}
      />
    </div>
  );
}
