/**
 * The wall (`/wall`): the screen across the room. It shows how things stand (core's `board.standing`: what waits for
 * a person, what is under way, what finished, what is wrong with the machines) in type that reads from a chair, and,
 * while something is on the stage, the staged assets in its place (core's `assets/stage.ts`). It decides nothing and
 * has no buttons: decisions are made on a task's or an asset's own page, on a device within reach.
 *
 * The stage is one row of the settings table. The demo has no asset table, so there the row lives in the in-memory
 * database and an ID is checked against the demo library.
 */
import { board, clearStage, getStage, showOnStage, type ShowInput, type Stage } from "@relay/core";
import { siteBoard, siteWorkers, boardProblem } from "./board.ts";
import { planMeters } from "./board-read.ts";
import { dataMode, getAsset, getAssets } from "./data.ts";
import { getDb, getMemoryDb } from "./db.ts";
import type { Asset, PlanMeter } from "./types.ts";

/** The wall counts what finished in this long: a working day, so the morning shows what the night did. */
export const WALL_SINCE_HOURS = 12;

const stageDb = () => (dataMode() === "db" ? getDb() : getMemoryDb());

export async function readStage(now: number = Date.now()): Promise<Stage | null> {
  return getStage(await stageDb(), now);
}

/** Put assets on the wall for whoever asked. Refusals are core's `StageError`. */
export async function showOnWall(input: ShowInput, now: number = Date.now()): Promise<Stage> {
  // the demo has no asset table: an ID is looked up in the demo library
  const find = async (id: string) => (await getAsset(id))?.asset ?? null;
  return showOnStage(await stageDb(), input, { now, ...(dataMode() === "db" ? {} : { find }) });
}

export async function clearWall(by: string): Promise<void> {
  await clearStage(await stageDb(), by);
}

declare global {
  // eslint-disable-next-line no-var
  var __relayStanding: { at: number; read: Promise<board.Standing> } | undefined;
}
const STANDING_TTL_MS = 20_000;

/**
 * How things stand over the wall's span, through core's one reader (`board.readStanding`, the same one behind
 * `relay status` and `relay_standing`), read at most once every 20 seconds per instance: a wall left on redraws that
 * often, and the Workers page shows the same problems.
 */
export function siteStanding(now: number = Date.now()): Promise<board.Standing> {
  const hit = globalThis.__relayStanding;
  if (hit && now - hit.at < STANDING_TTL_MS) return hit.read;
  const read = Promise.all([siteBoard(), siteWorkers(now)])
    .then(([session, workers]) => board.readStanding(session.board, { now, sinceHours: WALL_SINCE_HOURS, workers }))
    .catch((e: unknown) => {
      if (globalThis.__relayStanding?.read === read) globalThis.__relayStanding = undefined;
      throw e;
    });
  globalThis.__relayStanding = { at: now, read };
  return read;
}

export interface WallView {
  standing: board.Standing | null;
  /** Why the board could not be read, in its own words with the fix. */
  problem: string | null;
  /** The plan meters the site's header shows, with a reading. */
  meters: PlanMeter[];
  /** Assets in the library that wait for a review. */
  pendingAssets: number;
  stage: { stage: Stage; assets: Asset[] } | null;
  /** When the stored stage went up, whether or not its assets could be shown: what `/api/wall` answers, so the page's poller compares like with like. */
  stageAt: string | null;
}

export async function wallView(now: number = Date.now()): Promise<WallView> {
  const [standing, meters, pending, stage] = await Promise.all([
    siteStanding(now).then(
      (s) => ({ standing: s, problem: null }),
      (e: unknown) => ({ standing: null, problem: boardProblem(e) }),
    ),
    planMeters(now).then(
      (all) => all.filter((m) => m.percentUsed != null),
      () => [],
    ),
    getAssets({ status: "pending", limit: 50 }).then(
      (a) => a.length,
      () => 0,
    ),
    readStage(now).catch(() => null),
  ]);
  // an asset that was deleted or expired since it went up is left out; a stage with none left shows the status
  const assets = stage ? (await Promise.all(stage.assets.map((id) => getAsset(id).catch(() => null)))).flatMap((d) => (d ? [d.asset] : [])) : [];
  return { ...standing, meters, pendingAssets: pending, stage: stage && assets.length ? { stage, assets } : null, stageAt: stage?.at ?? null };
}
