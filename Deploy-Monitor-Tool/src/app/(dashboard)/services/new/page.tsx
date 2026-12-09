import { getAllGodaddyAccounts } from "@/lib/queries/godaddy-accounts";
import { getDistinctServiceTypes } from "@/lib/queries/services";
import { ServiceForm } from "@/components/service-form";

export const dynamic = "force-dynamic";

export default async function NewServicePage() {
  const [godaddyAccounts, dbServiceTypes] = await Promise.all([
    getAllGodaddyAccounts(),
    getDistinctServiceTypes(),
  ]);

  return (
    <div className="max-w-3xl mx-auto space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Add New Service</h1>
        <p className="text-muted-foreground">
          Register a new service to monitor
        </p>
      </div>
      <ServiceForm
        godaddyAccounts={JSON.parse(JSON.stringify(godaddyAccounts))}
        existingServiceTypes={dbServiceTypes}
      />
    </div>
  );
}
