import { redirect } from "next/navigation";

/**
 * The standalone "new server" form is gone — agents auto-provision a
 * server row when they register. Anyone hitting the old URL lands on
 * the Server Agents listing, where they can generate an activation key.
 */
export default function LegacyNewServerPage() {
  redirect("/backup/agents");
}
