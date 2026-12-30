import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BOUNCE_MS, CLEAR_KEY, HAND_KEYS, HAND_LIST_ID, HAND_PRESS, handCommand, handMove, pressGate } from "../lib/hand-keys.ts";

const source = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");

describe("handCommand", () => {
  it("moves, jumps and opens", () => {
    expect(handCommand({ key: "j" })).toEqual({ do: "move", by: 1 });
    expect(handCommand({ key: "ArrowUp" })).toEqual({ do: "move", by: -1 });
    expect(handCommand({ key: "3", code: "Digit3" })).toEqual({ do: "nth", n: 2 });
    expect(handCommand({ key: "7", code: "Digit7" })).toBeNull();
    expect(handCommand({ key: "h" })).toEqual({ do: "list", list: "tasks" });
    expect(handCommand({ key: "l" })).toEqual({ do: "list", list: "assets" });
    expect(handCommand({ key: "Enter" })).toEqual({ do: "open" });
    expect(handCommand({ key: "0", code: "Digit0" })).toEqual({ do: "clear" });
    expect(handCommand({ key: "?", shiftKey: true })).toEqual({ do: "help" });
  });

  it("presses only the buttons the table names", () => {
    for (const key of Object.keys(HAND_PRESS)) expect(handCommand({ key })).toEqual({ do: "press", key });
    for (const key of ["b", "m", " ", "Tab", "Delete", "constructor", "toString"]) expect(handCommand({ key })).toBeNull();
  });

  it("takes a letter with Caps Lock on, and not with Shift", () => {
    expect(handCommand({ key: "A" })).toEqual({ do: "press", key: "a" });
    expect(handCommand({ key: "J" })).toEqual({ do: "move", by: 1 });
    expect(handCommand({ key: "A", shiftKey: true })).toBeNull();
    expect(handCommand({ key: "R", shiftKey: true })).toBeNull();
  });

  it("shows an asset by slot with Shift and a digit key", () => {
    expect(handCommand({ key: "@", code: "Digit2", shiftKey: true })).toEqual({ do: "nth", n: 1, list: "assets", show: true });
    expect(handCommand({ key: "&", code: "Digit7", shiftKey: true })).toBeNull();
  });

  it("follows the layout: a character counts however the keyboard types it", () => {
    // AZERTY: digits and the full stop need Shift
    expect(handCommand({ key: "1", code: "Digit1", shiftKey: true })).toEqual({ do: "nth", n: 0 });
    expect(handCommand({ key: "0", code: "Digit0", shiftKey: true })).toEqual({ do: "clear" });
    expect(handCommand({ key: ".", code: "Comma", shiftKey: true })).toEqual({ do: "move", by: 1, list: "assets", show: true });
    // German: brackets need AltGr, which Windows reports as Ctrl with Alt and macOS as Alt
    expect(handCommand({ key: "[", code: "Digit8", ctrlKey: true, altKey: true })).toEqual({ do: "move", by: -1, list: "assets" });
    expect(handCommand({ key: "]", code: "Digit6", altKey: true })).toEqual({ do: "move", by: 1, list: "assets" });
  });

  it("leaves chords to the browser", () => {
    expect(handCommand({ key: "a", metaKey: true })).toBeNull();
    expect(handCommand({ key: "r", ctrlKey: true })).toBeNull();
    expect(handCommand({ key: "j", altKey: true })).toBeNull();
    expect(handCommand({ key: "a", ctrlKey: true, altKey: true })).toBeNull();
    expect(handCommand({ key: ".", metaKey: true })).toBeNull();
  });

  it("repeats a held key only for a plain move: nothing that decides or changes the wall", () => {
    expect(handCommand({ key: "j", repeat: true })).toEqual({ do: "move", by: 1 });
    expect(handCommand({ key: "]", repeat: true })).toEqual({ do: "move", by: 1, list: "assets" });
    for (const key of ["a", "r", "s", "0", ".", "Enter", "1", "?"]) expect(handCommand({ key, repeat: true })).toBeNull();
  });
});

describe("pressGate", () => {
  it("takes a key again only after it came up, whether or not the browser marks the repeat", () => {
    const gate = pressGate();
    expect(gate.down("a", 0)).toBe(true);
    // held: the system's repeat starts after half a second and is not always flagged as one
    expect(gate.down("a", 600)).toBe(false);
    expect(gate.down("a", 650)).toBe(false);
    gate.up("a");
    expect(gate.down("a", 1500)).toBe(true);
  });

  it("drops the second edge of a bouncing switch, and takes a deliberate second press", () => {
    const gate = pressGate();
    expect(gate.down("a", 1000)).toBe(true);
    gate.up("a");
    expect(gate.bounced("a", 1000 + BOUNCE_MS - 1)).toBe(true);
    expect(gate.down("a", 1000 + BOUNCE_MS - 1)).toBe(false);
    gate.up("a");
    expect(gate.down("a", 1000 + 2 * BOUNCE_MS)).toBe(true);
  });

  it("keeps keys apart, and forgets what was held when the window loses the focus", () => {
    const gate = pressGate();
    expect(gate.down("a", 0)).toBe(true);
    expect(gate.down("r", 10)).toBe(true);
    expect(gate.bounced("a", 20)).toBe(false);
    gate.reset();
    expect(gate.down("r", 1000)).toBe(true);
  });
});

describe("handMove", () => {
  it("steps and stops at the ends", () => {
    expect(handMove(4, 1, 1)).toBe(2);
    expect(handMove(4, 3, 1)).toBe(3);
    expect(handMove(4, 0, -1)).toBe(0);
    expect(handMove(0, -1, 1)).toBe(-1);
  });

  it("starts at the near end when nothing had the focus", () => {
    expect(handMove(4, -1, 1)).toBe(0);
    expect(handMove(4, -1, -1)).toBe(3);
  });

  it("after the focused card went away, next is the card that took its place", () => {
    expect(handMove(3, -1, 1, 1)).toBe(1);
    expect(handMove(3, -1, -1, 1)).toBe(0);
    expect(handMove(2, -1, 1, 5)).toBe(1);
  });
});

// The listener runs only in a browser. These hold together the three places a key is written down, so a key in the
// table without a button, a page without the listener, or a guide that lists another set fails here.
describe("the keys, the buttons and the guide", () => {
  const buttons = ["review-actions", "release-action", "requeue-action", "close-action"].map((f) => source(`../components/tasks/${f}.tsx`)).join("\n") + source("../components/hand/stage-buttons.tsx");
  const page = source("../components/hand/hand.tsx");
  const guide = source("../../../docs/OFFICE.md");

  it("has a button for every key that presses one", () => {
    for (const key of [...Object.keys(HAND_PRESS), CLEAR_KEY]) expect(buttons, key).toContain(`data-hand-key="${key}"`);
    const carried = [...buttons.matchAll(/data-hand-key="(.)"/g)].map((m) => m[1]!);
    expect([...new Set(carried)].sort()).toEqual([...Object.keys(HAND_PRESS), CLEAR_KEY].sort());
  });

  it("draws both lists under the ids the listener reads, and mounts the listener", () => {
    expect(page).toContain("<HandKeys />");
    expect(page).toContain("id={HAND_LIST_ID.tasks}");
    expect(page).toContain("id={HAND_LIST_ID.assets}");
    expect(new Set(Object.values(HAND_LIST_ID)).size).toBe(2);
  });

  it("lists every key in the help panel and in the guide", () => {
    const listed = new Set(HAND_KEYS.flatMap((k) => k.keys.map((key) => key.toLowerCase())));
    for (const key of [...Object.keys(HAND_PRESS), CLEAR_KEY]) expect(listed.has(key), key).toBe(true);
    const table = guide.slice(guide.indexOf("### Keys"), guide.indexOf("## Where were we?"));
    for (const k of HAND_KEYS) for (const key of k.keys) if (key !== "…" && key !== "6") expect(table, key).toContain(`\`${key}\``);
  });
});
