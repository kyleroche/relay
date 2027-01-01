import type { Metadata } from "next";
import { AutoRefresh } from "@/components/board/auto-refresh";
import { StageWatch } from "@/components/wall/stage-watch";
import { Wall } from "@/components/wall/wall";
import { viewerTimeZone } from "@/lib/tz-server";
import { wallView } from "@/lib/wall";

/**
 * The wall: relay for a screen across the room (DESIGN.md, "Wall"). No header, no footer, nothing to click. It
 * re-renders every 20 seconds, and at once when the stage changes.
 */

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Wall", description: "How things stand, for a screen across the room.", robots: { index: false } };

export default async function WallPage() {
  const now = Date.now();
  const [view, tz] = await Promise.all([wallView(now), viewerTimeZone()]);
  return (
    <>
      <AutoRefresh />
      <StageWatch at={view.stageAt} />
      <Wall view={view} now={now} tz={tz} />
    </>
  );
}
