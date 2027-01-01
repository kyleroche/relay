import type { Metadata } from "next";
import { AutoRefresh } from "@/components/board/auto-refresh";
import { Hand } from "@/components/hand/hand";
import { dataMode } from "@/lib/data";
import { handView } from "@/lib/hand";

/**
 * In hand: relay for the device you hold while the wall is across the room (DESIGN.md, "In hand"). What waits for
 * you with its decisions, and the wall's remote. It re-renders every 20 seconds and after each decision.
 */

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "In hand", description: "What waits for you, and the remote for the wall.", robots: { index: false } };

export default async function HandPage() {
  const now = Date.now();
  const view = await handView(now);
  return (
    <>
      <AutoRefresh />
      <Hand view={view} now={now} canWrite={dataMode() === "db"} />
    </>
  );
}
