import { redirect } from "next/navigation";

/**
 * The standalone Servers page was merged into Server Agents.
 * Anyone hitting the old URL gets bounced to the new combined view.
 */
export default function LegacyServersPage() {
  redirect("/backup/agents");
}
