import { describe, expect, it } from "vitest";
import { HAND_KEYS, HAND_PRESS, handCommand, handMove } from "../lib/hand-keys.ts";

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
    for (const key of ["b", "m", "A", " ", "Tab", "Delete"]) expect(handCommand({ key })).toBeNull();
  });

  it("shows an asset by slot with Shift, whatever character the layout types for it", () => {
    expect(handCommand({ key: "@", code: "Digit2", shiftKey: true })).toEqual({ do: "nth", n: 1, list: "assets", show: true });
    expect(handCommand({ key: ".", code: "Period" })).toEqual({ do: "move", by: 1, list: "assets", show: true });
    expect(handCommand({ key: "[" })).toEqual({ do: "move", by: -1, list: "assets" });
    expect(handCommand({ key: "A", shiftKey: true })).toBeNull();
  });

  it("leaves chords to the browser", () => {
    expect(handCommand({ key: "a", metaKey: true })).toBeNull();
    expect(handCommand({ key: "r", ctrlKey: true })).toBeNull();
    expect(handCommand({ key: "j", altKey: true })).toBeNull();
  });

  it("repeats a held key only for a plain move: nothing that decides or changes the wall", () => {
    expect(handCommand({ key: "j", repeat: true })).toEqual({ do: "move", by: 1 });
    for (const key of ["a", "r", "s", "0", ".", "Enter", "1"]) expect(handCommand({ key, repeat: true })).toBeNull();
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

describe("HAND_KEYS", () => {
  it("lists every key that presses a button", () => {
    const listed = new Set(HAND_KEYS.flatMap((k) => k.keys.map((key) => key.toLowerCase())));
    for (const key of Object.keys(HAND_PRESS)) expect(listed.has(key)).toBe(true);
  });
});
