/**
 * How things stand: one summary of the board and the fleet for a person who has been away from it. It answers
 * "where were we?" in the order a person needs it: what waits for them, what is under way, what finished since they
 * last looked, and what is wrong with the machines. Pure: the callers read the board (the open tasks, the recent
 * activity, the workers) and this decides what to say.
 *
 * Three surfaces show the same summary through one reader (`readStanding`), each over its own span of "finished
 * since": the site's wall page (`/wall`, the screen across the room), `relay status` on a machine, and the
 * `relay_standing` tool an agent in front of relay calls before it speaks. `fleetProblems` is the watch on the fleet:
 * every line names what is wrong and the command that fixes it, and nothing here changes anything.
 *
 * Names, versions, titles and reasons in it are words other people, bots and worker machines wrote. They are cut to
 * one short line and put in quotes where a sentence of relay's own carries them, and nothing here acts on them.
 */
import { freshestReadings, type MeterWindow } from "../meters.ts";
import { ANY_LANE, CODE_LANES } from "../tasks/lanes.ts";
import { ASK_VERB, askOf, HOLD, parseEvalHold, type Ask, type RelayState } from "./mapping.ts";
import type { Board } from "@vercel/board";
import { listTasks, recentActivity, type BoardTask, type TaskActivity } from "./tasks.ts";
import { listWorkers, offLanes, ONESHOT_LABEL, servedLanes, workerOfClaim, type WorkerView } from "./workers.ts";

export interface StandingTask {
  id: string;
  title: string;
  project: string | null;
  lane: string | null;
  state: RelayState;
  /** When its thread last moved, when the caller knew; else when it was opened. */
  at: string;
  /** On a task that waits for a person: what it asks. */
  ask?: Ask;
  pr_url?: string;
  /** The worker running it. */
  worker?: string;
  /** Who asked, on a request. */
  requester?: string;
  /** Why it is held or how it failed: what a worker or the gate wrote, to be read as data. */
  reason?: string;
}

export type ProblemKind = "no_worker" | "worker_offline" | "lane_off" | "lane_unserved" | "not_taken" | "meter_high" | "version_behind";

export interface FleetProblem {
  kind: ProblemKind;
  /** Stable while the problem lasts (`worker_offline:studio`), so a caller can tell a new problem from a standing one. */
  key: string;
  /** `bad` stops work; `warn` will, or slows it. */
  severity: "bad" | "warn";
  summary: string;
  /** The command or the step that fixes it, for the person: relay runs none of these itself. */
  fix: string;
}

export interface Standing {
  at: string;
  since: string;
  needs_you: StandingTask[];
  under_way: StandingTask[];
  /** Tasks in a queue or waiting for a task they need. */
  queued: number;
  /** Done or closed since `since`, newest first. */
  finished: StandingTask[];
  problems: FleetProblem[];
  workers: { online: number; idle: number; offline: number };
  meters: Array<{ window: MeterWindow; used_percentage: number; resets_at: string | null }>;
}

export interface StandingInput {
  /** Every task that is not done or closed (`listTasks` with `state: "open"`). */
  open: readonly BoardTask[];
  /** The newest activity across the queues (`recentActivity`): when an open task's thread last moved. */
  recent: readonly TaskActivity[];
  /** The newest done and closed tasks (`recentActivity` with those states): a task's last activity is relay's line that it finished. */
  finished: readonly TaskActivity[];
  workers: readonly WorkerView[];
  now: number;
  /** What counts as "since you last looked", in milliseconds since the epoch. */
  since: number;
}

/** A queued task its lane's worker has not taken for this long is worth a look. */
export const NOT_TAKEN_MS = 30 * 60_000;
/** A plan meter above this is a problem: past the number the site's header turns red at. */
export const METER_HIGH = 90;

/** A length of time as a person says it: 40s, 12m, 3h, 2d. */
export function span(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s}s`;
  if (s < 5400) return `${Math.round(s / 60)}m`;
  if (s < 48 * 3600) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86_400)}d`;
}

const ASK_ORDER: Ask[] = ["accept", "release", "merge", "plan", "read", "outputs", "requeue"];

const versionParts = (v: string): number[] => (/^\d+(\.\d+)*/.exec(v)?.[0] ?? "").split(".").filter(Boolean).map(Number);
/** Negative when `a` is older than `b`. A version that is not numbers sorts as oldest. */
function compareVersions(a: string, b: string): number {
  const x = versionParts(a);
  const y = versionParts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

const inContainer = (w: Pick<WorkerView, "labels">): boolean => w.labels.includes("isolation:container");
/** Someone else's words as one short line: no line breaks, no quotes of their own to close ours, at most `max` characters. */
export function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").replace(/"/g, "'").trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
}
const quote = (title: string): string => `"${oneLine(title, 80)}"`;
/** A worker's name, a version, a lane's reason: what a machine said about itself, short and in quotes. */
/** What a task asks, as one line for a person: the verb and, for a request, who asked, in quotes since the name is theirs. */
export const askLine = (ask: Ask, requester?: string | null): string => `${ASK_VERB[ask]}${requester ? ` from ${quote(requester)}` : ""}`;

const said = (text: string): string => `"${oneLine(text, 40)}"`;
/** A worker that ran one task or one pass and exited (`relay work --once`, `--task`): gone on purpose. */
const oneShot = (w: Pick<WorkerView, "labels">): boolean => w.labels.includes(ONESHOT_LABEL);

/**
 * What is wrong with the fleet, worst first. Each problem is something a person can fix with the command it names;
 * a machine that was never set up for a lane is not one (a worker with only the Claude login is fine).
 */
export function fleetProblems(input: Pick<StandingInput, "open" | "recent" | "workers" | "now">): FleetProblem[] {
  const { now } = input;
  // a one-shot worker that is offline finished what it came for: it is not a machine to bring back
  const live = input.workers.filter((w) => !w.retired && !(w.state === "offline" && oneShot(w)));
  const up = live.filter((w) => w.state !== "offline");
  const served = new Set(servedLanes([...live]));
  const out: FleetProblem[] = [];

  if (!up.length) {
    out.push({
      kind: "no_worker",
      key: "no_worker",
      severity: "bad",
      summary: live.length ? "No worker is online: nothing in a queue will be picked up." : "No worker has registered on this board yet.",
      fix: live.length ? "On a worker machine: relay work status" : "On a machine with the logins: relay work --install --yes",
    });
  }
  for (const w of live.filter((x) => x.state === "offline")) {
    out.push({
      kind: "worker_offline",
      key: `worker_offline:${w.name}`,
      severity: "warn",
      summary: `${said(w.name)} is offline, last seen ${span(now - Date.parse(w.last_seen))} ago.`,
      fix: inContainer(w) ? "On that Mac: container system start, then relay work status" : "On that machine: relay work status",
    });
  }

  // a lane some worker is set up for and has lost, while nobody else serves it
  const off = new Map<string, string[]>();
  for (const w of up) for (const o of offLanes(w.labels)) if (!served.has(o.lane)) off.set(o.lane, [...(off.get(o.lane) ?? []), `${said(w.name)}${o.why ? ` (${oneLine(o.why, 40)})` : ""}`]);
  for (const [lane, where] of off) {
    const container = up.filter((w) => offLanes(w.labels).some((o) => o.lane === lane)).every(inContainer);
    out.push({
      kind: "lane_off",
      key: `lane_off:${lane}`,
      severity: "bad",
      summary: `Nobody serves the ${lane} lane. Off on ${where.join(", ")}.`,
      fix: container ? `From the Mac: relay work container login ${lane}, then relay work container update --yes` : `Log in to ${lane} on a worker, then restart it: relay work --install --yes`,
    });
  }

  const laneServed = (lane: string | null): boolean => (lane === ANY_LANE ? CODE_LANES.some((l) => served.has(l)) : !!lane && served.has(lane));
  const queued = input.open.filter((t) => t.state === "queued");
  const unserved = new Map<string, BoardTask[]>();
  for (const t of queued) if (t.lane && !laneServed(t.lane)) unserved.set(t.lane, [...(unserved.get(t.lane) ?? []), t]);
  for (const [lane, tasks] of unserved) {
    // with no worker up, or the lane reported off, the line above already says what is wrong and how to fix it
    if (!up.length || off.has(lane)) continue;
    const lanes = [...served].join(", ");
    const n = `${tasks.length} task${tasks.length === 1 ? " waits" : "s wait"}`;
    const move = `relay task requeue ${tasks[0]!.id} --lane <${lanes}>`;
    out.push({
      kind: "lane_unserved",
      key: `lane_unserved:${lane}`,
      severity: "bad",
      summary: lane === ANY_LANE ? `${n} for any code lane and no worker serves one (${CODE_LANES.join(", ")}).` : `${n} on the ${lane} lane and no worker serves it.`,
      fix: lane === ANY_LANE ? `Log a worker in to a code lane and restart it; relay doctor on that machine names what is missing. Or move one: ${move}` : `Log a worker in to ${lane} and restart it, or move one: ${move}`,
    });
  }

  // a queued task its lane's workers are free to take and have not: usually a worker that does not take this owner's tasks
  const at = new Map(input.recent.map((r) => [r.task.id, r.at]));
  for (const t of queued) {
    if (!laneServed(t.lane)) continue;
    const waited = now - Date.parse(at.get(t.id) ?? t.created_at);
    const takers = up.filter((w) => (t.lane === ANY_LANE ? w.lanes.some((l) => (CODE_LANES as readonly string[]).includes(l)) : w.lanes.includes(t.lane!)));
    if (waited < NOT_TAKEN_MS || takers.some((w) => w.running > 0)) continue;
    out.push({
      kind: "not_taken",
      key: `not_taken:${t.id}`,
      severity: "warn",
      summary: `${quote(t.title)} has waited ${span(waited)} though ${takers.map((w) => said(w.name)).join(", ")} serve${takers.length === 1 ? "s" : ""} ${t.lane} and ${takers.length === 1 ? "is" : "are"} free.`,
      fix: `The worker may not take this owner's tasks. On it: relay setup --board --from ${oneLine(t.owner, 80)}, or read ~/.harness/work.log`,
    });
  }

  for (const [window, { reading }] of freshestReadings([...live], now)) {
    if (reading.used_percentage <= METER_HIGH) continue;
    const resets = reading.resets_at && Date.parse(reading.resets_at) > now ? `, resets in ${span(Date.parse(reading.resets_at) - now)}` : "";
    out.push({
      kind: "meter_high",
      key: `meter_high:${window}`,
      severity: "warn",
      summary: `The ${window === "5h" ? "5-hour" : "weekly"} Claude window is at ${reading.used_percentage}%${resets}.`,
      fix: "Open new tasks on another lane (--lane codex), or wait for the window.",
    });
  }

  // only a version that reads as numbers can be the newest: a made-up one does not put every real worker behind it
  const newest = up.filter((w) => /^\d+(\.\d+){0,3}$/.test(w.version)).reduce<string | undefined>((best, w) => (best === undefined || compareVersions(w.version, best) > 0 ? w.version : best), undefined);
  for (const w of up) {
    if (!newest || compareVersions(w.version, newest) >= 0) continue;
    out.push({
      kind: "version_behind",
      key: `version_behind:${w.name}`,
      severity: "warn",
      summary: `${said(w.name)} runs relay ${said(w.version)}; the newest worker runs ${said(newest)}.`,
      fix: inContainer(w) ? "From the Mac: relay work container update --yes" : "On that machine: upgrade relay (the package, or git pull in a checkout), then relay work --install --yes",
    });
  }

  return out.sort((a, z) => Number(z.severity === "bad") - Number(a.severity === "bad"));
}

/** The summary. Tasks are in the order to act on them: what waits longest first within each kind of ask. */
export function standing(input: StandingInput): Standing {
  const { now, since } = input;
  const at = new Map(input.recent.map((r) => [r.task.id, r.at]));
  const live = input.workers.filter((w) => !w.retired);
  const item = (t: BoardTask, extra: Partial<StandingTask> = {}): StandingTask => ({
    id: t.id,
    title: t.title,
    project: t.project ?? null,
    lane: t.lane,
    state: t.state,
    at: at.get(t.id) ?? t.created_at,
    ...extra,
  });

  const needs_you = input.open
    .flatMap((t) => {
      const ask = askOf(t);
      if (!ask) return [];
      const why = t.state === "failed" ? t.reason : t.state === "held" || t.state === "blocked" ? t.hold?.reason : undefined;
      return [item(t, { ask, ...(t.pr ? { pr_url: t.pr.url } : {}), ...(t.requester ? { requester: oneLine(t.requester, 80) } : {}), ...(why ? { reason: oneLine(why, 400) } : {}) })];
    })
    .sort((a, z) => ASK_ORDER.indexOf(a.ask!) - ASK_ORDER.indexOf(z.ask!) || a.at.localeCompare(z.at));

  const under_way = input.open
    .flatMap((t) => {
      if (t.state === "running") {
        const worker = workerOfClaim(live, t.claim)?.name;
        return [item(t, worker ? { worker } : {})];
      }
      // work a step is still looking at; anything else that is blocked waits for a person and is listed there
      if (t.state !== "blocked" || t.hold?.kind !== HOLD.eval) return [];
      const wait = parseEvalHold(t.hold.reason);
      return [item(t, { reason: wait ? `${oneLine(wait.step, 40)} on the ${oneLine(wait.lane, 40)} lane is looking at it` : "a step is looking at it", ...(t.pr ? { pr_url: t.pr.url } : {}) })];
    })
    .sort((a, z) => a.at.localeCompare(z.at));

  // relay leaves a line in the thread when it completes or closes a task, so a finished task's last activity is when
  // it finished (a comment someone adds later moves it; a task finished by an older relay has its last reply's time)
  const finished = input.finished
    .filter((r) => (r.task.state === "done" || r.task.state === "closed") && Date.parse(r.at) >= since)
    .sort((a, z) => z.at.localeCompare(a.at))
    .map((r) => ({ ...item(r.task), at: r.at, ...(r.task.state === "closed" && r.task.reason ? { reason: oneLine(r.task.reason, 200) } : {}) }));

  return {
    at: new Date(now).toISOString(),
    since: new Date(since).toISOString(),
    needs_you,
    under_way,
    queued: input.open.filter((t) => t.state === "queued" || t.state === "waiting").length,
    finished,
    problems: fleetProblems(input),
    workers: { online: live.filter((w) => w.state === "online").length, idle: live.filter((w) => w.state === "idle").length, offline: live.filter((w) => w.state === "offline").length },
    meters: [...freshestReadings([...live], now)].map(([window, { reading }]) => ({ window, used_percentage: reading.used_percentage, resets_at: reading.resets_at })).sort((a, z) => a.window.localeCompare(z.window)),
  };
}

/** The longest "since" a caller may ask for. */
export const STANDING_MAX_HOURS = 14 * 24;
/** How many finished tasks a summary looks at, newest first: on a board that finishes more in the span, the oldest of them are left out. */
export const FINISHED_LIMIT = 100;
/** How many threads, newest activity first, a summary reads for when each task last moved. */
export const RECENT_LIMIT = 100;

export interface ReadStandingOptions {
  now?: number;
  sinceHours?: number;
  /** The workers, when the caller has read them already (a site keeps them for 20 seconds); read here otherwise. */
  workers?: readonly WorkerView[];
}

/**
 * Read the board and say how things stand: the one reader behind `relay status`, `relay_standing` and the site's
 * wall. Nothing is written.
 */
export async function readStanding(b: Board, opts: ReadStandingOptions = {}): Promise<Standing> {
  const now = opts.now ?? Date.now();
  const hours = Math.min(Math.max(opts.sinceHours ?? 24, 1 / 60), STANDING_MAX_HOURS);
  const [open, recent, finished, workers] = await Promise.all([
    listTasks(b, { state: "open", limit: 1000 }),
    recentActivity(b, { limit: RECENT_LIMIT }),
    recentActivity(b, { states: ["done", "closed"], limit: FINISHED_LIMIT }),
    opts.workers ?? listWorkers(b, now),
  ]);
  return standing({ open, recent: recent.rows, finished: finished.rows, workers, now, since: now - hours * 3_600_000 });
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * The summary as lines of plain text, for a terminal or for an agent to say aloud. Titles, names and reasons are other
 * people's and workers' words: each is one line in quotes, never followed. With `max`, each list shows that many
 * tasks and says how many more there are; the counts in the headings are always the whole number.
 */
export function standingLines(s: Standing, opts: { max?: number } = {}): string[] {
  const now = Date.parse(s.at);
  const where = (t: StandingTask): string => [t.project, t.lane].filter(Boolean).join(", ");
  const lines: string[] = [];
  const list = (tasks: readonly StandingTask[], line: (t: StandingTask) => string): void => {
    const shown = opts.max === undefined ? tasks : tasks.slice(0, opts.max);
    for (const t of shown) lines.push(`  ${line(t)}`);
    if (shown.length < tasks.length) lines.push(`  and ${tasks.length - shown.length} more`);
  };
  lines.push(s.needs_you.length ? `${plural(s.needs_you.length, "task")} wait${s.needs_you.length === 1 ? "s" : ""} for you:` : "Nothing waits for you.");
  list(s.needs_you, (t) => `${askLine(t.ask!, t.requester)}: ${quote(t.title)} (${t.id}; ${where(t)}; ${span(now - Date.parse(t.at))})${t.pr_url ? ` ${t.pr_url}` : ""}`);
  lines.push(s.under_way.length ? `${plural(s.under_way.length, "task")} under way:` : "Nothing is running.");
  list(s.under_way, (t) => `${quote(t.title)} (${t.id}; ${where(t)})${t.worker ? ` on ${said(t.worker)}` : ""}${t.reason ? `: ${t.reason}` : ""}`);
  if (s.queued) lines.push(`${plural(s.queued, "task")} queued.`);
  const ago = span(now - Date.parse(s.since));
  lines.push(s.finished.length ? `${plural(s.finished.length, "task")} finished in the last ${ago}:` : `Nothing finished in the last ${ago}.`);
  list(s.finished, (t) => `${t.state === "closed" ? "closed" : "done"}: ${quote(t.title)} (${t.id}; ${where(t)})`);
  const w = s.workers;
  lines.push(`Workers: ${w.online} online${w.idle ? `, ${w.idle} idle` : ""}${w.offline ? `, ${w.offline} offline` : ""}.${s.meters.map((m) => ` Claude ${m.window === "5h" ? "5-hour" : "weekly"} ${m.used_percentage}%.`).join("")}`);
  for (const p of s.problems) lines.push(`${p.severity === "bad" ? "Problem" : "Watch"}: ${p.summary} Fix: ${p.fix}`);
  return lines;
}
