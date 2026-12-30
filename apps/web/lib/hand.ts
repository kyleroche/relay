/**
 * The device in hand (`/hand`, docs/OFFICE.md): what waits for a person in the order to act on it, with the tasks
 * themselves so the page can carry their decisions, and what the wall's remote needs. The summary is core's
 * (`board.standing`, the one behind the wall, `relay status` and `relay_standing`), made here from the board as it
 * is at this render and never from the wall's 20-second copy: a decision made on this page must be gone from the
 * list when the page comes back. It reads what the wall's reader reads, less the finished tasks, which this page
 * does not show.
 */
import { board, STAGE_MAX } from "@relay/core";
import { boardProblem, siteBoard, siteReach, siteWorkers, type SiteReach } from "./board.ts";
import { openTasks } from "./board-read.ts";
import { getAsset, getAssets } from "./data.ts";
import type { Asset } from "./types.ts";
import { readStage } from "./wall.ts";

/** How many assets the wall's remote lists: the ones that wait for a review, then the newest. Up to four more are in front of them when the wall shows assets that are not among these. */
export const HAND_ASSETS = 12;

export interface HandTasks {
  /** Why the board could not be read, in its own words with the fix. */
  problem: string | null;
  /** What waits for a person, in the order to act on it: by what is asked, then the longest wait first. */
  waiting: Array<{ task: board.BoardTask; ask: board.Ask }>;
  underWay: number;
  queued: number;
  /** The workers that are not retired, and how many of them are online or idle. */
  workers: board.WorkerView[];
  up: number;
  /** What the site may settle; undefined when the board could not be read. */
  reach?: SiteReach;
  /** What is wrong with the workers, each with its fix. */
  problems: board.FleetProblem[];
}

export interface HandView extends HandTasks {
  /** What is on the wall now, in order; an asset that is gone is left out, as on the wall. */
  staged: Asset[];
  /** Whether one more fits beside what is up, by the stored stage: an asset that is gone still holds its place. */
  canAdd: boolean;
  /** The assets the remote offers, in an order that showing one does not change; a staged asset the list would leave out is in front. */
  assets: Asset[];
  /** The library could not be read, which is not the same as holding nothing. */
  assetsProblem: boolean;
}

async function handTasks(now: number): Promise<HandTasks> {
  try {
    const session = await siteBoard();
    const [open, recent, all, reach] = await Promise.all([openTasks(), board.recentActivity(session.board, { limit: board.RECENT_LIMIT }), siteWorkers(now), siteReach()]);
    const workers = all.filter((w) => !w.retired);
    const s = board.standing({ open, recent: recent.rows, finished: [], workers, now, since: now });
    const byId = new Map(open.map((t) => [t.id, t]));
    const waiting = s.needs_you.flatMap((n) => {
      const task = byId.get(n.id);
      return task && n.ask ? [{ task, ask: n.ask }] : [];
    });
    return { problem: null, waiting, underWay: s.under_way.length, queued: s.queued, workers, up: s.workers.online + s.workers.idle, reach, problems: s.problems };
  } catch (e) {
    return { problem: boardProblem(e), waiting: [], underWay: 0, queued: 0, workers: [], up: 0, problems: [] };
  }
}

export async function handView(now: number = Date.now()): Promise<HandView> {
  const [tasks, stage, library] = await Promise.all([
    handTasks(now),
    readStage(now).catch(() => null),
    // a rejected asset or an older version is not what anyone asks to see
    getAssets({ limit: 100 }).then(
      (all) => ({ ok: true, rows: all.filter((a) => a.status !== "rejected" && a.status !== "superseded") }),
      () => ({ ok: false, rows: [] as Asset[] }),
    ),
  ]);
  const known = new Map(library.rows.map((a) => [a.id, a]));
  const stored = stage?.assets ?? [];
  const staged = (
    await Promise.all(
      stored.map(
        (id) =>
          known.get(id) ??
          getAsset(id).then(
            (d) => d?.asset ?? null,
            () => null,
          ),
      ),
    )
  ).flatMap((a) => (a ? [a] : []));
  // The list keeps its order whatever is shown, so stepping through it with the keys goes forward and not back to
  // what was just put up. What is on the wall and not in the list is put in front, to stay in reach of the remote.
  const listed = library.rows.slice(0, HAND_ASSETS);
  const inList = new Set(listed.map((a) => a.id));
  const assets = [...staged.filter((a) => !inList.has(a.id)), ...listed];
  return { ...tasks, staged, canAdd: stored.length > 0 && stored.length < STAGE_MAX, assets, assetsProblem: !library.ok };
}
