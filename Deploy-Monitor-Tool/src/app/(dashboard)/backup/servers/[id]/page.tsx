import { redirect } from "next/navigation";
import { getServerById } from "@/lib/queries/servers";

export const dynamic = "force-dynamic";

/**
 * Legacy `/backup/servers/<id>` URLs (e.g. bookmarks, emails) → redirect
 * to the corresponding Server Agent detail page so nothing breaks during
 * the UI consolidation.
 */
export default async function LegacyServerDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const serverId = parseInt(id);
  if (Number.isNaN(serverId)) redirect("/backup/agents");

  const server = await getServerById(serverId);
  if (server?.agent_id) {
    redirect(`/backup/agents/${server.agent_id}`);
  }
  redirect("/backup/agents");
}
