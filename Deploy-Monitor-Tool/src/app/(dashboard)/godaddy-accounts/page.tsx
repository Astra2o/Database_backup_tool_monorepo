import { getAllGodaddyAccounts } from "@/lib/queries/godaddy-accounts";
import { GodaddyAccountsClient } from "./godaddy-accounts-client";

export const dynamic = "force-dynamic";

export default async function GodaddyAccountsPage() {
  const accounts = await getAllGodaddyAccounts();

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">
          GoDaddy Delegate Accounts
        </h1>
        <p className="text-muted-foreground">
          Manage GoDaddy delegate access accounts used for service tracking
        </p>
      </div>
      <GodaddyAccountsClient
        accounts={JSON.parse(JSON.stringify(accounts))}
      />
    </div>
  );
}
