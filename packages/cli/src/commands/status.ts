/**
 * `relay status`: how things stand, read from the board with this machine's own login. It answers "where were we?"
 * in one screen: what waits for you and what each task asks, what is under way, what finished since you last ran it,
 * and what is wrong with the workers, each problem with the command that fixes it. The same summary is the site's
 * wall page and the `relay_standing` tool (core's `board/standing.ts`). It reads and changes nothing on the board.
 *
 * "Since you last looked" is kept per machine in `~/.harness/cache/status.json`: the time of the last run. `--since`
 * overrides it and leaves it alone.
 */
import type { Command } from "commander";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { board, parseDuration, relayHome } from "@relay/core";
import { act, openBoard } from "./_board.ts";

export const statusStatePath = (home: string = relayHome()): string => join(home, "cache", "status.json");

/** With nothing remembered and nothing asked, a day. */
const DEFAULT_HOURS = 24;

/**
 * How many hours back "finished since" reaches: `--since` when given (refused when it is no duration), else since
 * the last run this machine remembers, else a day. Never less than a minute, never more than the summary reads.
 */
export function sinceHours(opts: { since?: string; last?: string; now: number }): number {
  const clamp = (h: number): number => Math.min(Math.max(h, 1 / 60), board.STANDING_MAX_HOURS);
  if (opts.since !== undefined) {
    const seconds = parseDuration(opts.since);
    if (!seconds) throw new board.TaskError(`--since: '${opts.since}' is not a length of time. Use 90m, 8h or 2d.`, 400);
    return clamp(seconds / 3600);
  }
  const last = opts.last ? Date.parse(opts.last) : NaN;
  return Number.isNaN(last) || last >= opts.now ? DEFAULT_HOURS : clamp((opts.now - last) / 3_600_000);
}

function lastRun(path: string): string | undefined {
  try {
    const at = (JSON.parse(readFileSync(path, "utf8")) as { at?: unknown }).at;
    return typeof at === "string" ? at : undefined;
  } catch {
    return undefined;
  }
}

export function registerStatus(program: Command): void {
  program
    .command("status")
    .option("--since <duration>", "what counts as finished recently, e.g. 8h or 2d (default: since the last relay status on this machine, else 24h)")
    .option("--json")
    .description("How things stand on the board: what waits for you, what is under way, what finished since you last looked, and what is wrong with the workers")
    .action((o: { since?: string; json?: boolean }) =>
      act(async () => {
        const now = Date.now();
        const path = statusStatePath();
        const last = lastRun(path);
        const hours = sinceHours({ ...(o.since !== undefined ? { since: o.since } : {}), ...(last ? { last } : {}), now });
        const s = await board.readStanding(openBoard(), { now, sinceHours: hours });
        if (o.json) console.log(JSON.stringify(s, null, 2));
        else for (const line of board.standingLines(s)) console.log(line);
        if (o.since === undefined) {
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, `${JSON.stringify({ at: new Date(now).toISOString() })}\n`);
        }
      }),
    );
}
