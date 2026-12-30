import { describe, expect, it } from "vitest";
import { board } from "@relay/core";
import { sinceHours } from "../src/commands/status.ts";

const NOW = Date.parse("2026-12-30T18:00:00Z");

describe("relay status: what counts as since you last looked", () => {
  it("is a day when this machine remembers no earlier run", () => {
    expect(sinceHours({ now: NOW })).toBe(24);
    expect(sinceHours({ now: NOW, last: "not a time" })).toBe(24);
    expect(sinceHours({ now: NOW, last: new Date(NOW + 60_000).toISOString() })).toBe(24);
  });

  it("is the time since the last run, held between a minute and what the summary reads", () => {
    expect(sinceHours({ now: NOW, last: new Date(NOW - 3 * 3_600_000).toISOString() })).toBe(3);
    expect(sinceHours({ now: NOW, last: new Date(NOW - 1000).toISOString() })).toBeCloseTo(1 / 60);
    expect(sinceHours({ now: NOW, last: "2026-01-01T00:00:00Z" })).toBe(board.STANDING_MAX_HOURS);
  });

  it("takes --since over what it remembers and refuses what is no duration", () => {
    expect(sinceHours({ now: NOW, since: "8h", last: new Date(NOW - 3_600_000).toISOString() })).toBe(8);
    expect(sinceHours({ now: NOW, since: "2d" })).toBe(48);
    expect(() => sinceHours({ now: NOW, since: "yesterday" })).toThrow("--since: 'yesterday' is not a length of time. Use 90m, 8h or 2d.");
  });
});
