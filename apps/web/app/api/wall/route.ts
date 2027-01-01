import { NextResponse } from "next/server";
import { readStage } from "@/lib/wall";

export const dynamic = "force-dynamic";

/**
 * Internal: what is on the wall's stage, as the one value the wall page polls so it can redraw the moment something
 * is put up or taken down (the status itself refreshes on the page's own 20-second tick). proxy.ts requires a
 * session for this route (lib/access.ts).
 */
export async function GET() {
  const stage = await readStage().catch(() => null);
  return NextResponse.json({ stage: stage ? stage.at : null }, { headers: { "cache-control": "no-store" } });
}
