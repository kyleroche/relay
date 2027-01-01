import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearStage, getStage, migrate, openDb, parseStage, repo, showOnStage, stageAssets, STAGE_MAX, STAGE_TTL_MS, StageError, type Db } from "../src/index.ts";

let db: Db;
const ids: string[] = [];
beforeAll(async () => {
  db = await openDb({ file: ":memory:" });
  await migrate(db);
  for (let i = 0; i < 6; i++) ids.push((await repo.createAsset(db, { title: `Look ${i}`, kind: "image", mime: "image/png", size: 1, sha256: `s${i}`, storageKey: `k/${i}.png`, createdBy: "agent:claude" })).id);
});
afterAll(() => db.close());

describe("the stage: what the wall shows in place of the status", () => {
  it("is empty until something is put up, holds who put it up, and is cleared", async () => {
    expect(await getStage(db)).toBeNull();
    const s = await showOnStage(db, { assets: [ids[0]!], by: "human:ada", note: "  the collar  " });
    expect(s).toMatchObject({ assets: [ids[0]], by: "human:ada", note: "the collar" });
    expect(await getStage(db)).toEqual(s);
    expect(await clearStage(db, "human:ada")).toBe(true);
    expect(await getStage(db)).toBeNull();
    expect(await clearStage(db, "human:ada")).toBe(false);
    // every change is in the feed with who made it
    const rows = (await repo.listEvents(db, { limit: 10 })).filter((e) => e.kind.startsWith("wall."));
    expect(rows.map((e) => [e.kind, e.actor])).toEqual([
      ["wall.cleared", "human:ada"],
      ["wall.shown", "human:ada"],
    ]);
  });

  it("add keeps the line that is up unless it brings one, and a note is one line", async () => {
    await showOnStage(db, { assets: [ids[0]!], by: "human:ada", note: "the first cut" });
    const added = await showOnStage(db, { assets: [ids[1]!], by: "bot:concierge", mode: "add" });
    expect(added).toMatchObject({ note: "the first cut", by: "bot:concierge" });
    expect((await showOnStage(db, { assets: [ids[2]!], by: "bot:concierge", mode: "add", note: "now\nwith  the third" })).note).toBe("now with the third");
    await clearStage(db, "human:ada");
  });

  it("an agent puts up a picture as it is, and a page of its author's making only once a person approved it", async () => {
    const page = await repo.createAsset(db, { title: "Landing", kind: "html", mime: "text/html", size: 1, sha256: "p1", storageKey: "k/p1.html", createdBy: "agent:claude" });
    await expect(showOnStage(db, { assets: [page.id], by: "bot:concierge", reviewedOnly: true })).rejects.toThrow(`Asset ${page.id} is html and pending: a person approves it, or shows it from its own page, before an agent can put it on the wall.`);
    expect(await getStage(db)).toBeNull();
    // a pending picture is what an agent shows to have it looked at
    expect((await showOnStage(db, { assets: [ids[0]!], by: "bot:concierge", reviewedOnly: true })).assets).toEqual([ids[0]]);
    // the person who has the page open shows what they like
    expect((await showOnStage(db, { assets: [page.id], by: "human:ada" })).assets).toEqual([page.id]);
    await repo.reviewAsset(db, page.id, { decision: "approved", by: "human:ada" });
    expect((await showOnStage(db, { assets: [page.id], by: "bot:concierge", reviewedOnly: true })).assets).toEqual([page.id]);
    await clearStage(db, "human:ada");
  });

  it("adds beside what is up, each asset once, and keeps the newest four", async () => {
    await showOnStage(db, { assets: [ids[0]!, ids[1]!], by: "human:ada" });
    expect((await showOnStage(db, { assets: [ids[2]!, ids[0]!], by: "bot:concierge", mode: "add" })).assets).toEqual([ids[1], ids[2], ids[0]]);
    expect((await showOnStage(db, { assets: [ids[3]!, ids[4]!], by: "bot:concierge", mode: "add" })).assets).toEqual([ids[2], ids[0], ids[3], ids[4]]);
    expect((await showOnStage(db, { assets: [ids[5]!], by: "human:ada" })).assets).toEqual([ids[5]]);
    expect(stageAssets(["a", "b"], ["b"], "add")).toEqual(["a", "b"]);
    await clearStage(db, "human:ada");
  });

  it("refuses nothing, too many, and an ID that is no asset, and leaves the stage as it was", async () => {
    await showOnStage(db, { assets: [ids[0]!], by: "human:ada" });
    await expect(showOnStage(db, { assets: [" "], by: "human:ada" })).rejects.toThrow("Name at least one asset to show.");
    await expect(showOnStage(db, { assets: ids.slice(0, STAGE_MAX + 1), by: "human:ada" })).rejects.toThrow(`The wall shows at most ${STAGE_MAX} assets at once.`);
    await expect(showOnStage(db, { assets: [ids[1]!, "01NOPE"], by: "human:ada" })).rejects.toThrow(new StageError("No asset 01NOPE.", 404));
    expect((await getStage(db))?.assets).toEqual([ids[0]]);
    await clearStage(db, "human:ada");
  });

  it("ends by itself, and a stored value that is no stage is none", async () => {
    const now = Date.parse("2026-12-30T18:00:00Z");
    await showOnStage(db, { assets: [ids[0]!], by: "human:ada" }, { now });
    expect(await getStage(db, now + STAGE_TTL_MS)).not.toBeNull();
    expect(await getStage(db, now + STAGE_TTL_MS + 1)).toBeNull();
    for (const raw of [undefined, "", "{", "[]", JSON.stringify({ assets: [], by: "x", at: new Date(now).toISOString() }), JSON.stringify({ assets: [1], by: "x", at: new Date(now).toISOString() }), JSON.stringify({ assets: ["a"], by: "x", at: "soon" }), JSON.stringify({ assets: ["a"], by: "x", at: new Date(now + 3_600_000).toISOString() })]) {
      expect(parseStage(raw, now)).toBeNull();
    }
    await clearStage(db, "human:ada");
  });

  it("asks the caller's own library when one is given", async () => {
    const s = await showOnStage(db, { assets: ["demo-1"], by: "human:demo" }, { find: async (id) => (id === "demo-1" ? { kind: "image", status: "pending" } : null) });
    expect(s.assets).toEqual(["demo-1"]);
    await clearStage(db, "human:ada");
  });
});
