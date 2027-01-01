/**
 * The wall in mock mode (lib/wall.ts): how things stand on the demo board, and the stage a person or an agent puts
 * assets on, kept in the in-memory database and checked against the demo library.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { StageError, STAGE_TTL_MS } from "@relay/core";
import { clearWall, readStage, showOnWall, siteStanding, wallView } from "../lib/wall.ts";

const saved = { data: process.env.RELAY_DATA, url: process.env.DATABASE_URL };
const reset = () => {
  globalThis.__relayBoard = undefined;
  globalThis.__relayWorkers = undefined;
  globalThis.__relayReach = undefined;
  globalThis.__relayStanding = undefined;
  globalThis.__relayMemoryDb = undefined;
};

beforeAll(() => {
  process.env.RELAY_DATA = "mock";
  delete process.env.DATABASE_URL;
  reset();
});
afterAll(() => {
  if (saved.data === undefined) delete process.env.RELAY_DATA;
  else process.env.RELAY_DATA = saved.data;
  if (saved.url !== undefined) process.env.DATABASE_URL = saved.url;
  reset();
});

const HERO = "01K7A0MOCKASSET0000000001A";
const TEASER = "01K7A0MOCKASSET0000000002A";

describe("the wall", () => {
  it("says how the demo board stands: every kind of ask, the run on its worker, and the worker that is offline", async () => {
    const s = await siteStanding();
    expect(s.needs_you.map((t) => t.ask)).toEqual(["release", "merge", "plan", "outputs", "requeue"]);
    expect(s.under_way.some((t) => t.worker === "studio")).toBe(true);
    expect(s.queued).toBeGreaterThan(0);
    expect(s.finished.map((t) => t.state).sort()).toEqual(["closed", "done"]);
    expect(s.workers).toEqual({ online: 1, idle: 1, offline: 1 });
    expect(s.problems.map((p) => p.key)).toEqual(["worker_offline:field"]);
  });

  it("shows the status until something is put up, then the staged assets with their view URLs", async () => {
    const before = await wallView();
    expect(before.stage).toBeNull();
    expect(before.pendingAssets).toBe(3);
    expect(before.problem).toBeNull();

    await showOnWall({ assets: [HERO], by: "human:demo", note: "The hero" });
    await showOnWall({ assets: [TEASER], by: "human:demo", mode: "add" });
    const up = await wallView();
    expect(up.stage?.assets.map((a) => a.id)).toEqual([HERO, TEASER]);
    expect(up.stage?.stage.by).toBe("human:demo");
    expect(up.standing).not.toBeNull();

    // adding beside kept the line that was up, and the page's poller is told the same time the stored stage has
    expect(up.stage?.stage.note).toBe("The hero");
    expect(up.stageAt).toBe((await readStage())?.at);

    await clearWall("human:demo");
    expect(await readStage()).toBeNull();
    const down = await wallView();
    expect(down.stage).toBeNull();
    expect(down.stageAt).toBeNull();
  });

  it("refuses an ID that is no asset, and a stage ends by itself", async () => {
    await expect(showOnWall({ assets: ["01NOPE"], by: "human:demo" })).rejects.toThrow(new StageError("No asset 01NOPE.", 404));
    const now = Date.now();
    await showOnWall({ assets: [HERO], by: "human:demo" }, now);
    expect((await readStage(now + STAGE_TTL_MS - 1000))?.assets).toEqual([HERO]);
    expect(await readStage(now + STAGE_TTL_MS + 1000)).toBeNull();
    await clearWall("human:demo");
  });
});
