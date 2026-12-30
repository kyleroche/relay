/**
 * The page for the device in hand in mock mode (lib/hand.ts): what waits for a person on the demo board, in the order
 * to act on it and as the tasks themselves, and what the wall's remote offers.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { board } from "@relay/core";
import { siteBoard } from "../lib/board.ts";
import { HAND_ASSETS, handView } from "../lib/hand.ts";
import { clearWall, showOnWall, siteStanding } from "../lib/wall.ts";

const saved = { data: process.env.RELAY_DATA, url: process.env.DATABASE_URL };
const reset = () => {
  globalThis.__relayBoard = undefined;
  globalThis.__relayWorkers = undefined;
  globalThis.__relayReach = undefined;
  globalThis.__relayStanding = undefined;
  globalThis.__relayMemoryDb = undefined;
};

beforeAll(async () => {
  process.env.RELAY_DATA = "mock";
  delete process.env.DATABASE_URL;
  reset();
  // The first read starts the demo board and the in-memory database, which takes seconds on a slow machine and is
  // not what any test here measures.
  await Promise.all([handView(), siteStanding()]);
  globalThis.__relayStanding = undefined;
}, 60_000);
afterAll(() => {
  if (saved.data === undefined) delete process.env.RELAY_DATA;
  else process.env.RELAY_DATA = saved.data;
  if (saved.url !== undefined) process.env.DATABASE_URL = saved.url;
  reset();
});

const HERO = "01K7A0MOCKASSET0000000001A";
const TEASER = "01K7A0MOCKASSET0000000002A";

const SUPERSEDED = "01K7A0MOCKASSET0000000001B";
const pause = () => new Promise((r) => setTimeout(r, 15));

describe("handView", () => {
  it("lists what waits for a person as the wall does, with each task so a card can carry its decision", async () => {
    const [view, wall] = await Promise.all([handView(), siteStanding()]);
    expect(view.problem).toBeNull();
    expect(view.waiting.length).toBeGreaterThan(0);
    expect(view.waiting.map((w) => [w.task.id, w.ask])).toEqual(wall.needs_you.map((t) => [t.id, t.ask]));
    expect(view.waiting.every((w) => w.task.title.length > 0 && w.task.channel.startsWith("work/"))).toBe(true);
    expect([view.underWay, view.queued]).toEqual([wall.under_way.length, wall.queued]);
    expect(view.up).toBe(wall.workers.online + wall.workers.idle);
    expect(view.problems.map((p) => p.key)).toEqual(["worker_offline:field"]);
  });

  it("orders two tasks that ask the same thing by how long each has waited, not by when it was opened", async () => {
    const b = (await siteBoard()).board;
    const open = async (title: string) => (await board.openTask(b, { project: "relay", repo: "acme/relay", title, body: "A small change, written out in enough words.", lane: "claude" })).id;
    const older = await open("Opened first, failed last");
    await pause();
    const newer = await open("Opened last, failed first");
    // a run leaves its result in the thread and then fails the task; the board keeps no time for the failure itself,
    // so the thread's last message is when the task came to wait
    const fail = async (id: string) => {
      const worker = b.as(board.workerProfile("studio", "claude"));
      const claim = await worker.tasks.claim(id);
      await worker.reply(id, { text: "The lane exited 1." });
      await claim.fail("the lane exited 1");
    };
    await pause();
    await fail(newer);
    await pause();
    await fail(older);

    const ids = (await handView()).waiting.filter((w) => w.task.id === older || w.task.id === newer).map((w) => w.task.id);
    expect(ids).toEqual([newer, older]);
    // and the wall, read anew, says the same
    globalThis.__relayStanding = undefined;
    expect((await siteStanding()).needs_you.filter((t) => t.id === older || t.id === newer).map((t) => t.id)).toEqual([newer, older]);
    for (const id of [older, newer]) await board.closeTask(b, undefined, id, { reason: "test" });
  });

  it("reads the board anew: a decision made a moment ago is gone from the list while the wall's summary still holds it", async () => {
    globalThis.__relayStanding = undefined;
    const before = await handView();
    const first = before.waiting.find((w) => w.ask === "requeue")!;
    expect((await siteStanding()).needs_you.map((t) => t.id)).toContain(first.task.id);
    await board.closeTask((await siteBoard()).board, undefined, first.task.id, { reason: "not needed" });
    const after = await handView();
    expect(after.waiting.map((w) => w.task.id)).not.toContain(first.task.id);
    expect(after.waiting).toHaveLength(before.waiting.length - 1);
    // the wall's 20-second copy is what this page must not be drawn from
    expect((await siteStanding()).needs_you.map((t) => t.id)).toContain(first.task.id);
  });

  it("says the board could not be read, and still works the wall's remote", async () => {
    const kept = globalThis.__relayBoard;
    const down = Promise.reject(new Error("no login"));
    down.catch(() => {});
    globalThis.__relayBoard = down;
    try {
      const view = await handView();
      expect(view.problem).toMatch(/no login/);
      expect(view.waiting).toEqual([]);
      expect(view.reach).toBeUndefined();
      expect(view.assets.length).toBeGreaterThan(0);
      expect(view.assetsProblem).toBe(false);
    } finally {
      globalThis.__relayBoard = kept;
    }
  });

  it("offers the assets worth showing, pending first, in an order that showing one does not change", async () => {
    const idle = await handView();
    expect(idle.staged).toEqual([]);
    expect(idle.canAdd).toBe(false);
    expect(idle.assets.length).toBeGreaterThan(0);
    expect(idle.assets.length).toBeLessThanOrEqual(HAND_ASSETS);
    expect(idle.assets.some((a) => a.status === "rejected" || a.status === "superseded")).toBe(false);
    const statuses = idle.assets.map((a) => a.status === "pending");
    expect(statuses).toEqual([...statuses].sort((a, z) => Number(z) - Number(a)));

    await showOnWall({ assets: [TEASER, HERO], by: "human:demo" });
    const up = await handView();
    expect(up.staged.map((a) => a.id)).toEqual([TEASER, HERO]);
    expect(up.canAdd).toBe(true);
    // stepping to the next asset and showing it must not send the list back to the one before
    expect(up.assets.map((a) => a.id)).toEqual(idle.assets.map((a) => a.id));
    expect(up.assets.map((a) => a.id)).toEqual(expect.arrayContaining([TEASER, HERO]));
  });

  it("shows a staged asset the list would leave out, and offers no Add once the stage is full", async () => {
    // an older version is not offered, but someone put it up: the remote must still show it as on the wall
    await showOnWall({ assets: [SUPERSEDED], by: "human:demo" });
    const one = await handView();
    expect(one.staged.map((a) => a.id)).toEqual([SUPERSEDED]);
    expect(one.assets[0]?.id).toBe(SUPERSEDED);
    expect(one.canAdd).toBe(true);

    const four = one.assets.filter((a) => a.id !== SUPERSEDED).slice(0, 3).map((a) => a.id);
    await showOnWall({ assets: four, by: "human:demo", mode: "add" });
    const full = await handView();
    expect(full.staged).toHaveLength(4);
    expect(full.canAdd).toBe(false);

    await clearWall("human:demo");
    const cleared = await handView();
    expect([cleared.staged, cleared.canAdd]).toEqual([[], false]);
  });
});
