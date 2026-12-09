import { redirect } from "next/navigation";

/**
 * The standalone "new server" form was removed — agents now self-provision
 * a server row when they register. Old links land back on the listing.
 */
export default function LegacyNewAgentPage() {
  redirect("/backup/agents");
}
