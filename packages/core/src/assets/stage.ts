/**
 * The stage: which assets the site's wall page (`/wall`) is showing in place of the status, so a render can be looked
 * at on the big screen while it is being talked about. One stage per relay, kept as one row of the settings table:
 * a person puts an asset up from its page, an agent with `relay_wall_show`, and the wall reads it.
 *
 * It holds asset IDs, never bytes or URLs: the wall signs its own short-lived view URLs when it draws. A stage nobody
 * cleared ends by itself after `STAGE_TTL_MS`, so yesterday's render is not what the screen shows in the morning.
 * Every change is a feed row (`wall.shown`, `wall.cleared`) with who made it.
 *
 * Two writers at the same moment: the later one wins, and an `add` that raced another may drop the other's asset.
 * A stage is one screen changed at a person's pace, so nothing here locks.
 */
import { getAsset, type AssetKind, type AssetStatus } from "../db/assets.ts";
import type { Db } from "../db/client.ts";
import { writeEvent } from "../db/events.ts";
import { getSetting, putSetting } from "../db/settings.ts";

export const STAGE_KEY = "wall.stage";
/** Up to this many assets side by side: enough to compare variants, few enough to see each from across a room. */
export const STAGE_MAX = 4;
export const STAGE_TTL_MS = 4 * 3_600_000;

export interface Stage {
  assets: string[];
  /** Who changed it last, as the feed names actors (`human:ada`, `bot:concierge`). */
  by: string;
  at: string;
  /** One line shown under the assets: what to look at. Another person's or an agent's words. */
  note: string | null;
}

/** A refusal with the HTTP status a route would answer. */
export class StageError extends Error {
  constructor(
    message: string,
    readonly status: number = 400,
  ) {
    super(message);
  }
}

/** A stored stage, or null when the value is not one or has run out. */
export function parseStage(raw: string | undefined, now: number = Date.now()): Stage | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<Stage>;
    if (!Array.isArray(v.assets) || !v.assets.length || v.assets.some((a) => typeof a !== "string") || typeof v.by !== "string" || typeof v.at !== "string") return null;
    const at = Date.parse(v.at);
    // a time ahead of the clock would never run out: it is no stage
    if (Number.isNaN(at) || now - at > STAGE_TTL_MS || at - now > 60_000) return null;
    return { assets: v.assets.slice(0, STAGE_MAX), by: v.by, at: v.at, note: typeof v.note === "string" && v.note ? v.note : null };
  } catch {
    return null;
  }
}

/** The assets to show after `add` joins what is already up: the newest `STAGE_MAX`, each once, in the order they went up. */
export function stageAssets(current: readonly string[], add: readonly string[], mode: "replace" | "add"): string[] {
  const next = mode === "add" ? [...current.filter((id) => !add.includes(id)), ...add] : [...add];
  return [...new Set(next)].slice(-STAGE_MAX);
}

export async function getStage(db: Db, now: number = Date.now()): Promise<Stage | null> {
  return parseStage(await getSetting(db, STAGE_KEY), now);
}

export interface ShowInput {
  assets: string[];
  by: string;
  /** One line under the assets. Without one, `add` keeps the line that is up. */
  note?: string | null;
  /** `add` keeps what is up and adds these beside it; `replace` (the default) shows only these. */
  mode?: "replace" | "add";
  /**
   * Set for a caller that is not a signed-in person (an agent's token). An asset that runs or embeds its own content
   * (`html`, `pdf`) then goes up only once a person approved it, so nothing unread fills the screen with a page of
   * its author's making. A person shows what they like from the asset's own page, which they have open.
   */
  reviewedOnly?: boolean;
}

/** What the stage needs to know of an asset. */
export type StagedAsset = { kind: AssetKind; status: AssetStatus };

export interface ShowOptions {
  now?: number;
  /** One asset by ID, or null: the library's own table by default; a site in demo mode asks its demo library. */
  find?: (id: string) => Promise<StagedAsset | null>;
}

/** The kinds whose own content runs or is embedded on the screen. */
const EMBEDS: readonly AssetKind[] = ["html", "pdf"];

/** Put assets on the stage. Every ID must be an asset in the library; a stage is never made of anything else. */
export async function showOnStage(db: Db, input: ShowInput, opts: ShowOptions = {}): Promise<Stage> {
  const now = opts.now ?? Date.now();
  const find = opts.find ?? ((id: string) => getAsset(db, id));
  const ids = [...new Set(input.assets.map((a) => a.trim()).filter(Boolean))];
  if (!ids.length) throw new StageError("Name at least one asset to show.");
  if (ids.length > STAGE_MAX) throw new StageError(`The wall shows at most ${STAGE_MAX} assets at once.`);
  for (const id of ids) {
    const asset = await find(id);
    if (!asset) throw new StageError(`No asset ${id}.`, 404);
    if (input.reviewedOnly && EMBEDS.includes(asset.kind) && asset.status !== "approved" && asset.status !== "published") {
      throw new StageError(`Asset ${id} is ${asset.kind} and ${asset.status}: a person approves it, or shows it from its own page, before an agent can put it on the wall.`, 403);
    }
  }
  const up = input.mode === "add" ? await getStage(db, now) : null;
  // one line of text on one line of the screen, whoever wrote it
  const note = input.note?.replace(/\s+/g, " ").trim().slice(0, 200) || null;
  const stage: Stage = { assets: stageAssets(up?.assets ?? [], ids, input.mode ?? "replace"), by: input.by, at: new Date(now).toISOString(), note: note ?? up?.note ?? null };
  await putSetting(db, STAGE_KEY, JSON.stringify(stage));
  await writeEvent(db, { kind: "wall.shown", actor: input.by, summary: `Put ${stage.assets.length} asset${stage.assets.length === 1 ? "" : "s"} on the wall`, payload: { assets: stage.assets, mode: input.mode ?? "replace", ...(note ? { note } : {}) } });
  return stage;
}

/** Back to the status. True when something was up. */
export async function clearStage(db: Db, by: string): Promise<boolean> {
  // the settings table deletes by prefix, and this is one row: emptied, it reads as no stage
  const was = await getSetting(db, STAGE_KEY);
  if (!was) return false;
  await putSetting(db, STAGE_KEY, "");
  await writeEvent(db, { kind: "wall.cleared", actor: by, summary: "Cleared the wall" });
  return true;
}
