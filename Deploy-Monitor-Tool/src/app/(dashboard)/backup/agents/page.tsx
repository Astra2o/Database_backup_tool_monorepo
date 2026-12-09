import { getAgentsWithServers } from "@/lib/queries/agents";
import { getMonitoolPublicUrl } from "@/lib/monitool-url";
import { AgentsClient } from "./agents-client";

export const dynamic = "force-dynamic";

export default async function ServerAgentsPage() {
  const agents = await getAgentsWithServers();

  // Resolved server-side from MONITOOL_PUBLIC_URL / AUTH_URL /
  // NEXTAUTH_URL so the install guide shows the production URL even
  // when an admin is browsing via localhost / ngrok. Falls back to
  // `window.location.origin` client-side when none of those are set.
  const monitoolUrl = getMonitoolPublicUrl();

  return (
    <AgentsClient
      agents={JSON.parse(JSON.stringify(agents))}
      monitoolUrl={monitoolUrl}
    />
  );
}
