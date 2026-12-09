/**
 * `relay work`: this machine becomes a worker (docs/WORKERS.md). The queue is the team's Vercel Board: the worker
 * shows itself in `relay/workers` with the lanes its logins allow, claims the oldest ready task under `work/` whose
 * lane it serves, runs it with the vendor CLI under the machine's own login, opens the PR and reports in the task's
 * thread. With nothing to take it waits on the board. It reaches the board with this machine's own Vercel login.
 *
 *   relay work                 foreground loop; logs to $RELAY_HOME/work.log
 *   relay work --once          drain the queue once and exit
 *   relay work --install       print the LaunchAgent (macOS) or systemd user unit (Linux); --yes writes and starts it
 *   relay work --uninstall     stop and remove the service; --yes to do it
 *   relay work status          the service, the board's workers, the log tail
 *   relay work forget <name>   hide a retired worker (a renamed or decommissioned machine); it shows again if it runs `relay work`
 *
 * Isolation tier 2 (docs/WORKERS.md, "Isolation"): `--isolation container` runs the whole worker inside one
 * persistent Linux container made with Apple's `container` CLI. `--install` builds the image, creates the container
 * with a named volume at /home/relay, runs `relay setup --site` inside when this machine is in site mode (the device
 * flow's code streams to this terminal), prints the login commands and installs a service that keeps the container running.
 * `relay work container shell|status|stop|start|rm|logs` wrap the container commands; `relay work container update`
 * rebuilds the image from this relay and recreates the container on the same volume (the site token and the logins
 * in it are kept, so no new device flow), which is also what `--install --yes` does over an existing container.
 * `relay work container login [claude|gh|vercel|codex|grok|all]` makes the logins inside from the Mac: Claude Code, gh
 * and the Vercel CLI (the board's login) in this terminal, fx's codex and grok with the authorize URL opened here and the browser's redirect caught on this Mac
 * and handed to the login server inside (@relay/core work/login.ts).
 * Inside the container the image
 * sets RELAY_ISOLATION=container and `relay work` adds the labels `isolation:container` and `sandbox:on` or
 * `sandbox:container`, waits for the board and the logins instead of exiting, and names itself `<host>-container`.
 */
import type { Command } from "commander";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { CONTAINER_CPUS, CONTAINER_HOME, CONTAINER_IMAGE, CONTAINER_LOGIN_COMMAND, CONTAINER_LOGIN_COMMAND_WHY, CONTAINER_MEMORY, CONTAINER_NAME, CONTAINER_PASSTHROUGH_ENV, CONTAINER_RELAY_HOME, CONTAINER_SANDBOX_LABEL, CONTAINER_SITE_LOGIN_COMMAND, CONTAINER_VOLUME, CONTAINER_WORKER_HOST_ENV, CONTAINER_WORKER_NAME_ENV, containerLoginSteps, containerPlan, containerSettingsFrom, containerStateFrom, containerWorkerName, imageStatus, isLoginProvider, lanesFromDoctorOutput, loginDonePage, loginStatesFromDoctorOutput, manualLoginSteps, parseLoginCallback, parseLoginUrl, parseSiteTokenCheck, replayUrl, board, IDLE_WAIT_MS, ISOLATION_LABEL, ISOLATIONS, laneRunner, loadConfig, LOGIN_CALLBACK_PORTS, WORKER_LANES, LOGIN_PROVIDERS, LOGIN_TIMEOUT_MS, NO_SANDBOX_LABEL, readSiteConfig, relayHome, runtimePaths, runWorker, stableNodePath, SANDBOX_ON_LABEL, serviceFileShape, servicePlan, vercelSecrets, type BriefSource, type ContainerPlan, type Isolation, type LoginProvider, type LoginRedirect, type SiteTokenCheck } from "@relay/core";
import { log, onPath, openReady } from "./_common.ts";
import { bwrapProbe, containerReport, detectLanes, inContainer, type ContainerReport } from "./probes.ts";

interface WorkOptions {
  once?: boolean;
  task?: string;
  billing?: string;
  cap?: string;
  lanes?: string;
  jobs: string;
  name?: string;
  maxMinutes: string;
  keep?: boolean;
  /** commander's `--no-sandbox`: true unless the flag was passed. */
  sandbox: boolean;
  install?: boolean;
  uninstall?: boolean;
  yes?: boolean;
  isolation?: string;
  site?: string;
  invite?: string;
  memory?: string;
  cpus?: string;
}

/** What the command runs on the machine; tests substitute recorders. */
export interface WorkDeps {
  /** Run and capture (non-interactive). */
  sh: (words: string[], opts?: { timeoutMs?: number }) => { ok: boolean; out: string };
  /** Run with this terminal's stdio (interactive: the device flow, a shell, a long build). Returns the exit code. */
  run: (words: string[], opts?: { cwd?: string }) => number;
  onPath: (bin: string) => string | undefined;
  platform: NodeJS.Platform;
  /**
   * Start a process with stdin, stdout and stderr piped: `fx login` inside the container, whose output is read for
   * the authorize URL and whose stdin gets the code (`relay work container login`). Default: child_process.spawn.
   */
  spawn?: (words: string[]) => ChildProcess;
  /** The login ports the container publishes to this Mac's loopback (default LOGIN_CALLBACK_PORTS); tests hold their own. */
  publishedPorts?: readonly number[];
}

const defaultSpawn = (words: string[]): ChildProcess => spawn(words[0]!, words.slice(1), { stdio: ["pipe", "pipe", "pipe"] });

/** `relay work` runs the built-in adapters only; a lane an app serves is claimed by that app's own worker on the board. */
const LANES: readonly string[] = WORKER_LANES;
const assertBuiltinLanes = (lanes: readonly string[]): void => {
  for (const l of lanes) if (!LANES.includes(l)) throw new Error(`--lanes: '${l}' is not one of ${LANES.join(", ")}. relay work runs the built-in lanes ${LANES.join(", ")}; an app that serves another lane claims it with its own worker on the board`);
};
const list = (s: string | undefined): string[] => (s ?? "").split(",").map((x) => x.trim()).filter(Boolean);
export const workLogPath = (): string => join(relayHome(), "work.log");

function fileLog(path: string): (m: string) => void {
  mkdirSync(dirname(path), { recursive: true });
  return (m: string) => {
    const line = `${new Date().toISOString()} ${m}`;
    console.error(`[relay work] ${m}`);
    try {
      appendFileSync(path, line + "\n");
    } catch {
      /* unwritable home: stderr still has it */
    }
  };
}

/**
 * The board this machine works from, as its own Vercel login sees it (`vercel login`, or `BOARD_TOKEN` in CI, or
 * `BOARD_URL` for a local board). No relay credential is involved: what the worker may claim is what the board's
 * grants give that login.
 */
export async function openWorkBoard(): Promise<{ session: board.BoardSession; where: string }> {
  const cfg = loadConfig();
  try {
    const session = await board.connectBoard(board.openBoard(cfg.board), cfg.board);
    const { url, name } = await session.board.discovery();
    return { session, where: `${name ? `the ${name} board` : "the board"} at ${url}` };
  } catch (e) {
    throw new Error(`cannot reach the board: ${board.describeBoardError(e)} (relay doctor's board line has the fix)`);
  }
}

/**
 * Memory for a task whose thread carries no brief yet: this machine's own database, or the hosted site it is set up
 * with. Best effort; a worker with neither runs on the repository's rules and the thread alone.
 */
const memoryBrief: BriefSource = async (q) => {
  const h = await openReady();
  try {
    return (await h.client.brief({ project: q.project, intent: "implement the task", maxTokens: 2500, lane: q.lane, issue: { title: q.title, body: q.body } })).text;
  } finally {
    await h.close();
  }
};

/** The `relay work` arguments an install bakes into the service (host) or the container's command. */
export function bakedArgs(o: Pick<WorkOptions, "lanes" | "jobs" | "name"> & Partial<Pick<WorkOptions, "sandbox">>): string[] {
  const args: string[] = [];
  if (o.lanes) args.push("--lanes", o.lanes);
  if (o.jobs && o.jobs !== "1") args.push("--jobs", o.jobs);
  if (o.name) args.push("--name", o.name);
  if (o.sandbox === false) args.push("--no-sandbox");
  return args;
}

function plan(o: Pick<WorkOptions, "lanes" | "jobs" | "name"> & Partial<Pick<WorkOptions, "sandbox">>, deps: WorkDeps, containerBin?: string) {
  const platform = deps.platform === "darwin" ? "darwin" : "linux";
  const rp = runtimePaths();
  // extra hosts for the Claude lane's sandbox travel with the service when set at install time
  const domains = process.env.RELAY_LANE_ALLOWED_DOMAINS;
  return servicePlan({
    platform,
    node: stableNodePath(),
    cliArgv: rp.cliArgv,
    args: bakedArgs(o),
    home: relayHome(),
    // RELAY_USER_HOME: the same override the hook installers honour, so tests and scripts/check-package.sh write no real LaunchAgent
    userHome: process.env.RELAY_USER_HOME ?? homedir(),
    path: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    ...(process.getuid ? { uid: process.getuid() } : {}),
    ...(domains ? { env: { RELAY_LANE_ALLOWED_DOMAINS: domains } } : {}),
    ...(containerBin ? { isolation: { kind: "container" as const, bin: containerBin } } : {}),
  });
}

export const defaultDeps: WorkDeps = {
  sh(words, opts) {
    try {
      return { ok: true, out: execFileSync(words[0]!, words.slice(1), { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: opts?.timeoutMs ?? 30_000 }).trim() };
    } catch (e) {
      // stderr first (the error's first line is what callers quote), then stdout: `relay doctor` inside exits 1 while a
      // login is missing and its report is still wanted
      const err = e as { stderr?: string; stdout?: string; message: string };
      const out = [err.stderr, err.stdout].map((s) => (s ?? "").toString().trim()).filter(Boolean).join("\n");
      return { ok: false, out: out || err.message };
    }
  },
  run(words, opts) {
    const r = spawnSync(words[0]!, words.slice(1), { stdio: "inherit", ...(opts?.cwd ? { cwd: opts.cwd } : {}) });
    return r.status ?? (r.error ? 1 : 0);
  },
  onPath,
  platform: process.platform,
};

function fmtWorker(w: board.WorkerView, now: number): string {
  const ago = Math.max(0, Math.round((now - new Date(w.last_seen).getTime()) / 1000));
  const seen = ago < 90 ? `${ago}s ago` : ago < 5400 ? `${Math.round(ago / 60)}m ago` : ago < 48 * 3600 ? `${Math.round(ago / 3600)}h ago` : `${Math.round(ago / 86_400)}d ago`;
  const state = w.retired ? "retired" : w.state;
  return `${w.name.padEnd(14)} ${state.padEnd(8)} ${(w.lanes.join(",") || "-").padEnd(18)} ${w.version.padEnd(8)} seen ${seen}${w.running ? `  running ${w.running}` : ""}${w.labels.length ? `  [${w.labels.join(",")}]` : ""}  (${w.by})`;
}

/** How `container system status` says Apple's container services are up. */
const servicesUp = (r: { ok: boolean; out: string }): boolean => r.ok && /^status\s+running/m.test(r.out);

export const SERVICES_DOWN = `Apple's container services are not running, so ${CONTAINER_NAME} cannot start`;
/** Said wherever an installed service file is found to predate the wrapper that starts the container services. */
export const SERVICE_FILE_OLD = "this service file does not start Apple's container services itself, so the worker stays offline after a restart of the Mac; relay work --install --yes rewrites it";

/**
 * The `container:` lines of `relay work status`: the container's row, or, when Apple's container services are down,
 * that and the fix (not "no container", which is all a `container list` that cannot connect would show).
 */
export function containerStatusLines(r: ContainerReport, service: { loaded: boolean; shape?: ReturnType<typeof serviceFileShape> }): string[] {
  const mode = service.shape?.mode ?? "host";
  const old = mode === "container" && !service.shape!.startsContainerSystem;
  const note = old ? [`           ${SERVICE_FILE_OLD}`] : [];
  if (!r.serviceRunning) {
    if (mode === "host") return ["container: Apple's container services are not running (only the container tier needs them: container system start)"];
    if (!old && service.loaded) return [`container: ${SERVICES_DOWN}. The service starts them each time it starts; if this line stays, run: container system start, and read the log below`];
    return [`container: ${SERVICES_DOWN}. Run: container system start`, ...note];
  }
  const c = r.container;
  return [`container: ${c.exists ? `${CONTAINER_NAME} ${c.state ?? "unknown"}${c.image ? ` (${c.image})` : ""}; relay work container status for the lanes inside` : `no ${CONTAINER_NAME} container (relay work --isolation container --install)`}`, ...note];
}

export function isolationOf(flag: string | undefined): Isolation {
  const v = (flag ?? "host").trim().toLowerCase();
  if (!(ISOLATIONS as readonly string[]).includes(v)) throw new Error(`--isolation: '${flag}' is not one of ${ISOLATIONS.join(", ")}`);
  return v as Isolation;
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((res) => {
    if (signal?.aborted) return res();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      res();
    }
    signal?.addEventListener("abort", done, { once: true });
  });

/**
 * Inside the container the process must stay up for `container exec` to reach it, so instead of exiting on "no
 * lanes" the worker waits for the board (a Vercel login inside) and the vendor logins, re-probing every 30 s.
 */
async function waitForReadiness(out: (m: string) => void, forced: string[] | undefined, signal: AbortSignal): Promise<string[]> {
  let said = "";
  for (;;) {
    const d = forced ? { lanes: forced, reasons: [] as string[] } : await detectLanes();
    const missing: string[] = [];
    const unreachable = await openWorkBoard().then(
      () => undefined,
      (e: unknown) => (e instanceof Error ? e.message : String(e)),
    );
    if (unreachable) missing.push(`no board yet (${unreachable}): log in from the Mac with: relay work container login vercel`);
    if (!d.lanes.length) missing.push(`no lanes yet: ${d.reasons.join("; ")}; log in from the Mac with: ${CONTAINER_LOGIN_COMMAND}`);
    if (!missing.length) return d.lanes;
    const msg = `waiting: ${missing.join(" | ")}`;
    if (msg !== said) out(msg);
    said = msg;
    await sleep(30_000, signal);
    if (signal.aborted) return [];
  }
}

export function registerWork(program: Command, version: string, deps: WorkDeps = defaultDeps): void {
  const work = program
    .command("work")
    .description("Make this machine a relay worker: claim queued tasks for the lanes its logins allow, run them, open PRs, report usage (docs/WORKERS.md)")
    // `work --yes` is this command's; `work container rm --yes` is the subcommand's (needs the whole chain positional)
    .enablePositionalOptions()
    .option("--once", "drain the queue once, then exit")
    .option("--task <id>", "run this one task and exit (what a sandbox started for an approved task does)")
    .option("--billing <how>", "subscription (this machine's logins, the default) or gateway: paid credits through the model gateway named by RELAY_GATEWAY_URL and RELAY_GATEWAY_TOKEN, for a sandbox run a person approved; claude lane only")
    .option("--cap <usd>", "with --billing gateway: the most the run may spend, in US dollars")
    .option("--lanes <list>", "force the lanes to serve (default: detected from logins), e.g. claude,codex")
    .option("--jobs <n>", "concurrent jobs (the lanes still serialize per vendor login)", "1")
    .option("--name <name>", "worker name (default: this host's short name)")
    .option("--max-minutes <n>", "time limit per run", "60")
    .option("--keep", "keep each clone under $RELAY_HOME/work after the run")
    .option("--no-sandbox", `run the Claude lane's Bash without Claude Code's OS sandbox (allowlist only); logged, and advertised as the label ${NO_SANDBOX_LABEL}`)
    .option("--isolation <tier>", `host (this user, Claude's OS sandbox around the lane) or container (the whole worker in the ${CONTAINER_NAME} container made with Apple's container CLI; the Mac's home is never mounted; docs/WORKERS.md "Isolation"). Default: host; with --install, the tier of the service already installed`)
    .option("--site <url>", "container mode: the hosted relay the worker inside joins (default: the site this machine is in)")
    .option("--invite <code>", "container mode: redeem an invite inside instead of the device flow")
    .option("--memory <size>", `container mode: the VM's memory (default ${CONTAINER_MEMORY}; the runtime's 1G default is too little for PGlite)`)
    .option("--cpus <n>", `container mode: the VM's CPUs (default ${CONTAINER_CPUS})`)
    .option("--install", "print the service file that runs `relay work` at login (LaunchAgent on macOS, systemd --user on Linux); --yes writes and starts it. With --isolation container: build the image, create the container, join the site inside (site mode only), install the service that keeps it running. Run again with no --isolation, it rewrites the service that is installed in its own tier")
    .option("--uninstall", "stop and remove that service (and, with --isolation container, the container; the volume with the logins stays); --yes to do it")
    .option("--yes", "write files and start/stop the service")
    .action(async (o: WorkOptions) => {
      const isolation = isolationOf(o.isolation);
      // `relay work --install` with no tier named keeps the tier of the service this machine already has
      if (o.install && o.isolation === undefined && installedShape()?.mode === "container") return containerServiceInstall(o);
      if (o.install || o.uninstall) return isolation === "container" ? containerInstallOrRemove(o) : installOrRemove(o);
      if (isolation === "container") return containerForeground();
      // a paid run: the gateway's address and credential come from the environment of whoever started this worker for
      // one approved task, never from a flag, and only the claude lane has a gateway adapter
      const billing = o.billing ?? "subscription";
      if (billing !== "subscription" && billing !== "gateway") throw new Error("--billing is subscription or gateway");
      const cap = o.cap === undefined ? undefined : Number(o.cap);
      let gateway: { baseUrl: string; token: string } | undefined;
      if (billing === "gateway") {
        if (!o.task) throw new Error("--billing gateway runs one approved task: pass --task <id>");
        if (!(cap !== undefined && Number.isFinite(cap) && cap > 0)) throw new Error("--billing gateway needs --cap <usd>: the most the run may spend");
        const baseUrl = process.env.RELAY_GATEWAY_URL?.trim();
        const token = process.env.RELAY_GATEWAY_TOKEN?.trim();
        if (!baseUrl || !token) throw new Error("--billing gateway needs RELAY_GATEWAY_URL and RELAY_GATEWAY_TOKEN in the environment");
        gateway = { baseUrl, token };
      }
      const lanes = gateway ? ["claude"] : o.lanes ? list(o.lanes) : undefined;
      if (lanes) assertBuiltinLanes(lanes);
      const jobs = Math.max(1, Number(o.jobs) || 1);
      const inside = inContainer();
      const host = (inside ? process.env[CONTAINER_WORKER_HOST_ENV] : undefined) || hostname();
      const name: string = o.name ?? (inside ? process.env[CONTAINER_WORKER_NAME_ENV] || containerWorkerName(host) : host.split(".")[0]!.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").slice(0, 64));
      const out = fileLog(workLogPath());
      const ac = new AbortController();
      const stop = () => ac.abort();
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      let serving = lanes;
      if (inside) {
        // the container's process must stay alive for `container exec`; wait for the board and the logins instead of exiting
        serving = await waitForReadiness(out, lanes, ac.signal);
        if (ac.signal.aborted) return;
      } else if (!serving) {
        const d = await detectLanes();
        serving = d.lanes;
        if (!serving.length) throw new Error(`no lanes to serve: ${d.reasons.join("; ")}. Log in, or force with --lanes.`);
        if (d.reasons.length) out(`not serving: ${d.reasons.join("; ")}`);
      }
      const debug = process.env.RELAY_DEBUG ? (m: string) => out(`debug: ${m}`) : undefined;
      // what the board's workers list says about how this worker runs its lanes
      const labels: string[] = [];
      let sandbox = o.sandbox;
      if (inside) {
        if (!labels.includes(ISOLATION_LABEL)) labels.push(ISOLATION_LABEL);
        // the nested sandbox: Claude Code's bubblewrap inside the VM when the runtime lets it start; otherwise the
        // container is the boundary and the label says so (never `sandbox:off`, which means a bare host)
        const probe = sandbox ? await bwrapProbe() : { ok: false, detail: "--no-sandbox" };
        if (!probe.ok) {
          sandbox = false;
          out(`nested sandbox off (${probe.detail}): the Claude lane's Bash runs with the allowlist alone, and a project's setup and verify commands run directly, inside this container, which is the boundary: they can reach the logins made in it. Advertised as ${CONTAINER_SANDBOX_LABEL}`);
          if (!labels.includes(CONTAINER_SANDBOX_LABEL)) labels.push(CONTAINER_SANDBOX_LABEL);
        } else if (!labels.includes(SANDBOX_ON_LABEL)) labels.push(SANDBOX_ON_LABEL);
      } else if (!sandbox) {
        // loud on purpose: this machine's Claude jobs run Bash with the rights of this OS user, boxed by the allowlist alone
        out(`WARNING: --no-sandbox: the Claude lane's Bash runs WITHOUT Claude Code's OS sandbox on ${name}. A fooled lane can read this user's files and reach any host; only the tool allowlist stands. Advertised as label ${NO_SANDBOX_LABEL} (docs/SECURITY.md, "Workers"). A project's own setup and verify commands still run under the sandbox runtime${gateway ? ", except in this paid run, where the microVM is the boundary" : "; where it cannot start, they fail and do not run"}.`);
        if (!labels.includes(NO_SANDBOX_LABEL)) labels.push(NO_SANDBOX_LABEL);
      }
      // a project's own commands: under the sandbox runtime on any host; directly only where the container (with no
      // nested sandbox) or a paid run's microVM is the boundary and holds nothing but what was put in it
      const commandSandbox = inside ? sandbox : !gateway;
      const { session, where } = await openWorkBoard();
      out(`relay work ${version}: ${name} serving ${serving.join(", ")} from ${where}; jobs=${jobs}, ${o.once ? "once" : `waiting on the board, looking again every ${Math.round(IDLE_WAIT_MS / 60_000)}m`}, sandbox ${sandbox ? "on" : inside ? "container" : "OFF"}, log ${workLogPath()}`);
      try {
        const r = await runWorker({
          session,
          name,
          host,
          lanes: serving,
          labels,
          version,
          jobs,
          ...(o.once ? { once: true } : {}),
          ...(o.task ? { only: o.task } : {}),
          log: out,
          ...(debug ? { debug } : {}),
          signal: ac.signal,
          job: { timeoutMs: Math.max(1, Number(o.maxMinutes) || 60) * 60_000, ...(o.keep ? { keep: true } : {}), laneRunner: laneRunner({ sandbox }), ...(gateway ? { paid: { gateway, capUsd: cap! } } : { brief: memoryBrief }), sandbox, commandSandbox, secrets: vercelSecrets({ log: out }) },
        });
        const count = (outcome: string): number => r.results.filter((x) => x.outcome === outcome).length;
        const parts = [`${count("review")} in review`, `${count("failed")} failed`, ...(count("eval") ? [`${count("eval")} waiting for an eval`] : []), ...(count("done") ? [`${count("done")} step task${count("done") === 1 ? "" : "s"} done`] : []), ...(count("held") ? [`${count("held")} held at the gate`] : []), ...(count("lost") ? [`${count("lost")} lost their claim`] : [])];
        out(`done: ${r.ran} job(s)${r.results.length ? `; ${parts.join(", ")}` : ""}`);
        if (count("failed")) process.exitCode = 1;
      } finally {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
      }
    });

  work
    .command("status")
    .option("--json")
    .description("The service on this machine, the workers on the board, and the last lines of work.log")
    .action(async (o: { json?: boolean }) => {
      const p = plan({ jobs: "1" }, deps);
      const installed = existsSync(p.path);
      const loaded = installed ? deps.sh(p.status).ok : false;
      // the container-mode service attaches to the container; the host-mode one runs relay itself
      const shape = installedShape();
      const mode = shape?.mode ?? "host";
      const container = deps.platform === "darwin" && !inContainer() && deps.onPath("container") ? await containerReport({ withDoctor: false }) : undefined;
      let workers: board.WorkerView[] = [];
      let where = "the board";
      let error: string | undefined;
      try {
        const opened = await openWorkBoard();
        where = opened.where;
        workers = await board.listWorkers(opened.session.board);
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
      }
      const logTail = existsSync(p.logPath) ? readFileSync(p.logPath, "utf8").trimEnd().split("\n").slice(-10) : [];
      if (o.json) {
        console.log(JSON.stringify({ service: { path: p.path, installed, loaded, mode }, container: container?.container ?? null, containerServices: container ? (container.serviceRunning ? "running" : "down") : null, where, workers, error: error ?? null, log: logTail }, null, 2));
        return;
      }
      console.log(`service:  ${installed ? (loaded ? "installed and loaded" : "installed, not loaded") : "not installed"}${installed ? ` (${mode} mode)` : ""} (${p.path})`);
      if (container) for (const l of containerStatusLines(container, { loaded, ...(shape ? { shape } : {}) })) console.log(l);
      console.log(`board:    ${where}`);
      if (error) console.log(`workers:  unavailable (${error})`);
      else if (!workers.length) console.log("workers:  none registered yet; run `relay work` or `relay work --install --yes`");
      else {
        const now = Date.now();
        console.log("workers:");
        for (const w of workers) console.log(`  ${fmtWorker(w, now)}`);
        const retired = workers.filter((w) => w.retired);
        if (retired.length) console.log(`  retired: offline for more than 7 days (${retired.map((w) => w.name).join(", ")}); relay work forget <name> hides one, and it comes back if that machine runs relay work again`);
      }
      if (logTail.length) {
        console.log(`log:      ${p.logPath}`);
        for (const l of logTail) console.log(`  ${l}`);
      }
    });

  work
    .command("forget")
    .argument("<name>", "the worker as `relay work status` lists it")
    .description("Hide a retired worker (a renamed or decommissioned machine) from the board's workers; its past runs stay in their threads, and it comes back if it runs relay work again")
    .action(async (name: string) => {
      const { session } = await openWorkBoard();
      const w = await board.forgetWorker(session.board, name);
      if (!w) {
        log(`no worker named '${name}' (relay work status lists them)`);
        process.exitCode = 1;
        return;
      }
      log(`forgot ${w.name} (${w.lanes.join(", ") || "no lanes"}; last seen ${w.last_seen.slice(0, 16)}Z); its past runs stay in their threads, and it registers again if that machine runs relay work`);
    });

  // ---------- relay work container <shell|status|stop|start|rm|logs> ----------
  const container = work
    .command("container")
    .enablePositionalOptions()
    .description(`The ${CONTAINER_NAME} container (relay work --isolation container): a shell inside, its status, stop/start/rm, logs (docs/WORKERS.md "Isolation")`);
  container
    .command("shell")
    .description(`a shell inside ${CONTAINER_NAME} as the relay user (container exec -it); the logins by hand happen here (relay work container login does them for you)`)
    .action(() => {
      const c = needContainer();
      process.exitCode = deps.run(c.plan.shell);
    });
  container
    .command("status")
    .description(`whether ${CONTAINER_NAME} exists and runs, then \`relay doctor\` inside, the lanes it would serve, and whether the site accepts the token in the volume`)
    .action(() => {
      const c = needContainer();
      // with the services down `container list` shows nothing, which would read as "no container"
      if (!servicesUp(deps.sh([c.bin, "system", "status"]))) return console.log(`container: ${SERVICES_DOWN}. Run: container system start`);
      const state = containerStateFrom(deps.sh([c.bin, "list", "--all", "--format", "json"]).out);
      if (!state.exists) return console.log(`container: no ${CONTAINER_NAME} (relay work --isolation container --install)`);
      console.log(`container: ${CONTAINER_NAME} ${state.state ?? "unknown"}`);
      console.log(`image:     ${imageStatus(state.image, `${CONTAINER_IMAGE}:${version}`).line}`);
      if (!state.running) return console.log("start it with: relay work container start");
      // `relay doctor` inside exits 1 while a login is missing; its output is still the report
      const doctor = deps.sh(c.plan.doctor, { timeoutMs: 120_000 }).out;
      if (doctor) console.log(doctor.replace(/^/gm, "  "));
      console.log(lanesLine(doctor));
      console.log(siteLine(parseSiteTokenCheck(deps.sh(c.plan.siteCheck, { timeoutMs: 60_000 }).out)));
    });
  container
    .command("stop")
    .description(`stop ${CONTAINER_NAME} (and unload the service that keeps it running, so it stays stopped)`)
    .action(() => {
      const c = needContainer();
      const p = plan({ jobs: "1" }, deps, c.bin);
      if (existsSync(p.path) && deps.sh(p.status).ok) {
        const r = deps.sh(p.unload[0]!);
        log(`${r.ok ? "unloaded" : "could not unload"} the service (${p.path})`);
      }
      const r = deps.sh(c.plan.stop, { timeoutMs: 60_000 });
      if (!r.ok) throw new Error(`container stop failed: ${r.out.split("\n")[0] ?? ""}`);
      log(`${CONTAINER_NAME} stopped; start again with: relay work container start`);
    });
  container
    .command("start")
    .description(`start ${CONTAINER_NAME}: through the service when it is installed, else detached`)
    .action(() => {
      const c = needContainer();
      const p = plan({ jobs: "1" }, deps, c.bin);
      if (existsSync(p.path)) {
        loadService(p.load, { tolerateLoaded: true });
        log(`service loaded (${p.path}); it runs: ${c.plan.attach.join(" ")}`);
        if (!installedShape()?.startsContainerSystem) log(SERVICE_FILE_OLD);
        return;
      }
      const r = deps.sh(c.plan.start, { timeoutMs: 120_000 });
      if (!r.ok) throw new Error(`container start failed: ${r.out.split("\n")[0] ?? ""}`);
      log(`${CONTAINER_NAME} started (no service installed; relay work --isolation container --install --yes adds one)`);
    });
  container
    .command("rm")
    .description(`remove ${CONTAINER_NAME} (stops it first); the ${CONTAINER_VOLUME} volume with the logins stays unless --volume`)
    .option("--volume", `also delete the ${CONTAINER_VOLUME} volume: every login inside is gone`)
    .option("--yes", "do it")
    .action((o: { volume?: boolean; yes?: boolean }) => {
      const c = needContainer();
      const words = [c.plan.stop, c.plan.remove, ...(o.volume ? [[c.bin, "volume", "delete", CONTAINER_VOLUME]] : [])];
      for (const w of words) console.log(`would run   ${w.join(" ")}`);
      if (!o.yes) return console.log("\nre-run with --yes to do it");
      for (const w of words) {
        const r = deps.sh(w, { timeoutMs: 60_000 });
        log(`${r.ok ? "ran" : "failed"}: ${w.join(" ")}${r.ok || !r.out ? "" : ` (${r.out.split("\n")[0]})`}`);
      }
    });
  container
    .command("logs")
    .option("-f, --follow", "keep printing")
    .option("-n <lines>", "lines from the end", "50")
    .description(`the worker's output inside ${CONTAINER_NAME} (container logs)`)
    .action((o: { follow?: boolean; n: string }) => {
      const c = needContainer();
      process.exitCode = deps.run(c.plan.logs(!!o.follow, Number(o.n) || undefined));
    });
  container
    .command("update")
    .description(`rebuild the ${CONTAINER_IMAGE} image from this relay and recreate ${CONTAINER_NAME} on it with today's flags; the ${CONTAINER_VOLUME} volume and its logins stay, and so does its site token while the site accepts it (one it refuses is replaced: the device flow runs again). Run after git pull or a package upgrade; prints the plan, --yes does it`)
    .option("--site <url>", "the hosted relay to join inside, only when the volume holds no token the site accepts (default: the site this machine is in)")
    .option("--invite <code>", "redeem an invite inside instead of the device flow, only when the volume holds no token the site accepts")
    .option("--memory <size>", "the VM's memory (default: what the container has now)")
    .option("--cpus <n>", "the VM's CPUs (default: what the container has now)")
    .option("--yes", "rebuild the image and recreate the container")
    .action((o: { site?: string; invite?: string; memory?: string; cpus?: string; yes?: boolean }) => containerInstall({ jobs: "1", maxMinutes: "60", sandbox: true, ...o }, "update"));
  container
    .command("login [provider]")
    .description(
      `make the logins inside ${CONTAINER_NAME} from this Mac: ${LOGIN_PROVIDERS.join(", ")}, site, or all (default). The vendor logins relay doctor inside already reports are skipped. codex and grok: fx's authorize URL opens in this Mac's browser and the redirect is caught here; claude, gh and vercel: the CLI runs in this terminal (paste a code, device code). site: joins the hosted relay this Mac is in from inside (the device flow prints its code here), only when the site does not accept the token in the volume`,
    )
    .option("--force", "log in again even when the volume already holds that login")
    .option("--no-open", "print each authorize URL instead of opening this Mac's browser")
    .option("--timeout <seconds>", "how long to wait for each browser login", String(LOGIN_TIMEOUT_MS / 1000))
    .action((provider: string | undefined, o: { force?: boolean; open: boolean; timeout: string }) => containerLogin(provider ?? "all", o));

  /** `lanes:` as `relay work container status` and `login` print it, from `relay doctor` output inside. */
  function lanesLine(doctor: string): string {
    const lanes = lanesFromDoctorOutput(doctor);
    if (lanes === undefined) return "lanes:     unknown (no lanes line from relay doctor inside)";
    return lanes.length ? `lanes:     ${lanes.join(", ")} (the container worker serves these)` : `lanes:     none yet; log in with: ${CONTAINER_LOGIN_COMMAND}`;
  }

  interface LoginResult {
    provider: LoginProvider | "site";
    outcome: "ok" | "skipped" | "failed";
    detail?: string;
    /** Print the by-hand steps for this provider under the failure. */
    manual?: boolean;
  }

  /**
   * `relay work container login [provider|all]`: the logins inside the container, driven from the Mac. Claude Code
   * and gh run in this terminal (`container exec -it`); for codex and grok fx runs with its browser off, the
   * authorize URL it prints is opened here, and the browser's redirect is caught by a listener on this Mac at the
   * port fx registered, then handed to the login server inside (login.ts). Logins the volume already holds are
   * skipped unless --force. `site` (and `all`, first) joins the hosted relay from inside when the site does not accept
   * the token in the volume. Ends with the lanes line from `relay doctor` inside and the site line.
   */
  async function containerLogin(which: string, o: { force?: boolean; open: boolean; timeout: string }): Promise<void> {
    const c = needContainer();
    if (which !== "all" && which !== "site" && !isLoginProvider(which)) throw new Error(`login: '${which}' is not one of ${[...LOGIN_PROVIDERS, "site", "all"].join(", ")}`);
    const wanted: LoginProvider[] = which === "all" ? [...LOGIN_PROVIDERS] : which === "site" ? [] : [which];
    const timeoutMs = Math.max(1, Number(o.timeout) || LOGIN_TIMEOUT_MS / 1000) * 1000;
    const listJson = deps.sh([c.bin, "list", "--all", "--format", "json"]).out;
    const state = containerStateFrom(listJson);
    if (!state.exists) throw new Error(`no ${CONTAINER_NAME} container; create it with: relay work --isolation container --install --yes`);
    if (!state.running) throw new Error(`${CONTAINER_NAME} is not running; start it with: relay work container start`);
    const results: LoginResult[] = [];
    let site: SiteTokenCheck | undefined;
    if (which === "all" || which === "site") {
      // the token is named for the worker the container was created as
      const r = siteLogin(needContainer(containerSettingsFrom(listJson)).plan, which === "site");
      site = r.site;
      if (r.result) results.push(r.result);
    }
    // doctor exits 1 while a login is missing; the report is its output either way
    const have = wanted.length ? loginStatesFromDoctorOutput(deps.sh(c.plan.doctor, { timeoutMs: 120_000 }).out) : undefined;
    for (const p of wanted) {
      if (have?.[p] && !o.force) {
        console.log(`${p.padEnd(7)} already in the volume (relay doctor inside); skipped (--force logs in again)`);
        results.push({ provider: p, outcome: "skipped" });
        continue;
      }
      const r = p === "claude" || p === "gh" || p === "vercel" ? ttyLogin(c.plan, p) : await oauthLogin(c.plan, p, { open: o.open, timeoutMs });
      results.push(r);
      console.log(`${p.padEnd(7)} ${r.outcome === "ok" ? "signed in" : `FAILED: ${r.detail ?? ""}`}${r.outcome === "ok" && r.detail ? ` (${r.detail})` : ""}`);
      if (r.outcome === "failed" && r.manual) {
        console.log("        by hand:");
        for (const step of manualLoginSteps(p)) console.log(`          ${step}`);
      }
    }
    const after = deps.sh(c.plan.doctor, { timeoutMs: 120_000 }).out;
    const now = loginStatesFromDoctorOutput(after);
    console.log(`logins:    ${LOGIN_PROVIDERS.map((p) => `${p} ${now[p] ? "ok" : "missing"}`).join(", ")} (relay doctor inside)`);
    console.log(lanesLine(after));
    // a machine with no site anywhere is not told about one: a hosted relay is optional
    if (which === "site" || site?.site || (which === "all" && !site)) console.log(siteLine(site));
    if (results.some((r) => r.outcome === "failed")) process.exitCode = 1;
  }

  /**
   * The site as a login: ask it whether it accepts the token in the volume and run `relay setup --site` inside (the
   * device flow, in this terminal) when it refuses it or there is none. A site that gives no answer is left alone.
   * The site joined is the one this Mac is in, else the one the volume's token is for. Under `all` a machine with no
   * site is passed over in silence, and nothing here fails the command unless `site` was asked for by name.
   */
  function siteLogin(p: ContainerPlan, asked: boolean): { site: SiteTokenCheck | undefined; result?: LoginResult } {
    const ask = () => parseSiteTokenCheck(deps.sh(p.siteCheck, { timeoutMs: 60_000 }).out);
    const say = (m: string) => console.log(`${"site".padEnd(7)} ${m}`);
    const s = ask();
    if (!s) {
      say("not checked: relay whoami inside gave no answer (relay work container update --yes brings a relay that has it)");
      return { site: s, ...(asked ? { result: { provider: "site", outcome: "failed", detail: "no answer from relay whoami inside" } } : {}) };
    }
    if (s.state === "accepted") {
      say(`joined as ${s.name}: ${s.site} accepts the token in the volume; skipped`);
      return { site: s, result: { provider: "site", outcome: "skipped" } };
    }
    if (s.state === "unreachable") {
      say(`${s.site} gave no answer from inside (${s.detail}); the token in the volume is kept, try again when the site answers`);
      return { site: s, ...(asked ? { result: { provider: "site", outcome: "failed", detail: s.detail } } : {}) };
    }
    const target = readSiteConfig().site ?? s.site;
    if (!target) {
      if (asked) throw new Error("login site: no site to join. Put this Mac in site mode first (relay setup --site <url>), or name one: relay work container update --site <url>");
      return { site: s };
    }
    say(s.state === "refused" ? `${s.site} refuses the token in the volume (${s.detail}); joining ${target} again from inside (approve the code it prints)…` : `joining ${target} from inside (approve the code it prints)…`);
    const code = deps.run(p.join(target));
    const after = ask();
    if (after?.state === "accepted") {
      say(`joined as ${after.name}`);
      return { site: after, result: { provider: "site", outcome: "ok" } };
    }
    const detail = code !== 0 ? `relay setup --site inside exited ${code}` : (after?.detail ?? "no answer from relay whoami inside");
    say(`FAILED: ${detail}`);
    return { site: after, result: { provider: "site", outcome: "failed", detail } };
  }

  /** Claude Code's /login (paste a code), and gh's and Vercel's device flows: the CLI runs in this terminal, inside the container. */
  function ttyLogin(p: ContainerPlan, provider: "claude" | "gh" | "vercel"): LoginResult {
    if (provider === "vercel") {
      console.log(`vercel  ${p.login.vercel.join(" ")}`);
      console.log("        the device code prints below; confirm it in this Mac's browser. The worker inside reaches the board as this login");
      const code = deps.run(p.login.vercel);
      return code === 0 ? { provider, outcome: "ok" } : { provider, outcome: "failed", detail: `vercel login exited ${code}`, manual: true };
    }
    if (provider === "claude") {
      console.log(`claude  ${p.login.claude.join(" ")}`);
      console.log("        type /login, open the URL it prints on this Mac, paste the code back, then /exit");
      const code = deps.run(p.login.claude);
      return code === 0 ? { provider, outcome: "ok" } : { provider, outcome: "failed", detail: `claude exited ${code}`, manual: true };
    }
    console.log(`gh      ${p.login.gh.join(" ")}`);
    console.log("        the device code prints below; enter it at github.com/login/device on this Mac");
    const code = deps.run(p.login.gh);
    if (code !== 0) return { provider, outcome: "failed", detail: `gh auth login exited ${code}`, manual: true };
    const r = deps.sh(p.login.ghSetupGit, { timeoutMs: 60_000 });
    if (!r.ok) return { provider, outcome: "failed", detail: `gh auth setup-git failed: ${r.out.split("\n")[0] ?? ""}`, manual: true };
    return { provider, outcome: "ok", detail: "gh auth setup-git done" };
  }

  /**
   * fx's two OAuth-redirect logins, from the Mac. fx runs inside with its browser off and stdin piped; its output is
   * read for the authorize URL, which names the redirect fx expects on a loopback port. A listener on this Mac at
   * that port catches the browser's redirect (a page says "signed in"), and the code goes to the login server inside:
   * for grok, pasted to fx's prompt on stdin (fx's own listener on a random port cannot be published); for codex,
   * replayed with `curl` on the container's loopback to Codex's listener on 1455, and pasted too in case fx asks.
   * When the port is already bound on this Mac and it is one the container publishes (1455), the published port and
   * relay-entry's forwarder deliver the redirect inside on their own, so there is no host listener and fx is left to
   * finish; any other busy port is a refusal, with the by-hand steps. A timeout kills fx and prints the same.
   */
  function oauthLogin(p: ContainerPlan, provider: "codex" | "grok", o: { open: boolean; timeoutMs: number }): Promise<LoginResult> {
    const words = p.login.fx(provider);
    const published = deps.publishedPorts ?? LOGIN_CALLBACK_PORTS;
    const pad = "        ";
    console.log(`${provider.padEnd(7)} ${words.join(" ")}`);
    return new Promise((resolve) => {
      const child = (deps.spawn ?? defaultSpawn)(words);
      let text = "";
      let pending = "";
      let redirect: LoginRedirect | undefined;
      let server: Server | undefined;
      let settled = false;
      let handedOver = false;
      const flush = () => {
        if (pending.trim()) console.log(`${pad}fx  ${pending}`);
        pending = "";
      };
      const finish = (r: Omit<LoginResult, "provider">) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        // close() alone keeps the browser's keep-alive connection, and the process with it
        server?.close();
        server?.closeAllConnections();
        if (child.exitCode === null && child.signalCode === null) child.kill();
        // the pipe to fx's stdin is this process's handle; open, it would keep relay running after fx is gone
        child.stdin?.end();
        flush();
        resolve({ provider, ...r });
      };
      const timer = setTimeout(() => finish({ outcome: "failed", detail: `timed out after ${Math.round(o.timeoutMs / 1000)}s waiting for the browser login`, manual: true }), o.timeoutMs);
      const onData = (chunk: Buffer | string) => {
        const s = chunk.toString();
        text += s;
        pending += s;
        const lines = pending.split("\n");
        pending = lines.pop()!;
        for (const l of lines) if (l.trim()) console.log(`${pad}fx  ${l}`);
        if (!redirect) {
          const r = parseLoginUrl(text);
          if (r) {
            redirect = r;
            listen(r);
          }
        }
      };
      child.stdout?.on("data", onData);
      child.stderr?.on("data", onData);
      child.on("error", (e) => finish({ outcome: "failed", detail: `could not run ${words[0]}: ${e.message}`, manual: true }));
      child.on("exit", (code, signal) => {
        if (settled) return;
        if (code === 0) return finish({ outcome: "ok", ...(redirect ? {} : { detail: "fx needed no browser" }) });
        finish({ outcome: "failed", detail: `fx login ${provider} exited ${code ?? signal}${redirect ? "" : " before printing an authorize URL"}`, manual: true });
      });

      function listen(r: LoginRedirect): void {
        const srv = createServer((req, res) => handle(r, req, res));
        srv.once("error", (e: NodeJS.ErrnoException) => {
          if (e.code === "EADDRINUSE" && published.includes(r.port)) {
            console.log(`${pad}127.0.0.1:${r.port} is the container's published port: the browser's redirect reaches the login server inside through it; waiting for fx to finish`);
            return openBrowser(r);
          }
          finish({ outcome: "failed", detail: `cannot listen on 127.0.0.1:${r.port} for the browser's redirect (${e.code === "EADDRINUSE" ? "the port is in use on this Mac" : e.message})`, manual: true });
        });
        srv.listen(r.port, "127.0.0.1", () => {
          server = srv;
          console.log(`${pad}listening on 127.0.0.1:${r.port} for the browser's redirect`);
          openBrowser(r);
        });
      }
      function openBrowser(r: LoginRedirect): void {
        if (!o.open) return console.log(`${pad}open this URL on this Mac:\n${pad}${r.url}`);
        const opener = deps.platform === "darwin" ? "open" : "xdg-open";
        const res = deps.sh([opener, r.url]);
        console.log(res.ok ? `${pad}opened ${r.url.split("?")[0]} in this Mac's browser; finish the sign-in there` : `${pad}could not open the browser (${res.out.split("\n")[0] ?? ""}); open this URL yourself:\n${pad}${r.url}`);
      }
      function handle(r: LoginRedirect, req: IncomingMessage, res: ServerResponse): void {
        const url = req.url ?? "/";
        if (!url.startsWith(r.path)) {
          res.writeHead(404);
          res.end();
          return;
        }
        const html = { "content-type": "text/html; charset=utf-8" };
        const cb = parseLoginCallback(url);
        if (cb.error) {
          const detail = `${cb.error}${cb.errorDescription ? `: ${cb.errorDescription}` : ""}`;
          res.writeHead(200, html);
          res.end(loginDonePage(provider, false, detail));
          return finish({ outcome: "failed", detail: `the provider answered ${detail}`, manual: true });
        }
        if (!cb.code) {
          res.writeHead(400, html);
          res.end(loginDonePage(provider, false, "the redirect carried no code"));
          return;
        }
        if (r.state && cb.state && cb.state !== r.state) {
          res.writeHead(400, html);
          res.end(loginDonePage(provider, false, "the state does not match this login"));
          return finish({ outcome: "failed", detail: "the redirect's state does not match the one fx sent (another login in flight?)", manual: true });
        }
        res.writeHead(200, html);
        res.end(loginDonePage(provider, true));
        if (handedOver) return;
        handedOver = true;
        if (provider === "codex") {
          const rr = deps.sh(p.login.replay(replayUrl(r, url)), { timeoutMs: 30_000 });
          console.log(rr.ok ? `${pad}redirect received; replayed to the Codex listener inside (${r.host}:${r.port}) and the code pasted to fx` : `${pad}redirect received; the replay inside failed (${rr.out.split("\n")[0] ?? ""}); pasting the code to fx`);
        } else console.log(`${pad}redirect received; pasting the code to fx`);
        child.stdin?.write(`${cb.code}\n`);
      }
    });
  }

  /**
   * The container CLI, checked, and the plan for this machine. `as` is the container's own row from `container list`:
   * a command that names the worker inside (the site join names its token for it) takes the name the container was
   * created with, which `--name` at install may have set, not one derived from this Mac's hostname.
   */
  function needContainer(as?: { workerName?: string; host?: string }): { bin: string; plan: ContainerPlan } {
    const bin = deps.onPath("container");
    if (!bin) throw new Error("Apple's container CLI is not on PATH. Install it from https://github.com/apple/container/releases, then: container system start");
    const host = as?.host ?? hostname();
    return { bin, plan: containerPlan({ bin, image: `${CONTAINER_IMAGE}:${version}`, context: join(relayHome(), "container"), workerName: as?.workerName ?? containerWorkerName(host), host }) };
  }

  /** Foreground container mode: keep this process attached to the container (what the service runs). */
  function containerForeground(): void {
    const c = needContainer();
    const state = containerStateFrom(deps.sh([c.bin, "list", "--all", "--format", "json"]).out);
    if (!state.exists) throw new Error(`no ${CONTAINER_NAME} container; create it with: relay work --isolation container --install --yes`);
    if (state.running) {
      log(`${CONTAINER_NAME} is already running; following its log (Ctrl-C leaves it running)`);
      process.exitCode = deps.run(c.plan.logs(true));
      return;
    }
    process.exitCode = deps.run(c.plan.attach);
  }

  /** What the service file on this machine runs, when there is one. */
  function installedShape(): ReturnType<typeof serviceFileShape> | undefined {
    const p = plan({ jobs: "1" }, deps);
    return existsSync(p.path) ? serviceFileShape(readFileSync(p.path, "utf8")) : undefined;
  }

  /**
   * `relay work --install` on a machine whose service keeps the container running: rewrite that service file as this
   * relay writes it, and nothing else. The image, the container and its volume stay; this is how an install picks up
   * a change to the service file without a rebuild.
   */
  function containerServiceInstall(o: WorkOptions): void {
    const baked = bakedArgs(o);
    if (baked.length) throw new Error(`the service on this machine keeps the ${CONTAINER_NAME} container running, and its options (${baked.filter((a) => a.startsWith("--")).join(", ")}) are baked into the container: pass --isolation container to recreate it with them, or --isolation host to replace it with a worker on this machine's own logins`);
    const c = needContainer();
    const p = plan({ jobs: "1" }, deps, c.bin);
    const loaded = deps.sh(p.status).ok;
    console.log(`service     ${p.path} keeps the ${CONTAINER_NAME} container running; this rewrites that file only (relay work container update rebuilds the image and the container, --isolation host replaces them with a worker on this machine's own logins)`);
    if (loaded && readFileSync(p.path, "utf8") === p.content) return console.log("up to date  the file is what this relay writes and the service is loaded; nothing to do");
    console.log(`would write ${p.path}:\n`);
    console.log(p.content.replace(/^/gm, "    "));
    if (loaded) console.log(`would run   ${p.unload[0]!.join(" ")}  (the service, so it does not restart the container while it is stopped)`);
    console.log(`would run   ${c.plan.stop.join(" ")}  (the service attaches to a stopped container; a job running inside stops with it)`);
    for (const w of p.load) console.log(`would run   ${w.join(" ")}`);
    console.log(`log file    ${p.logPath}`);
    if (!o.yes) return console.log("\nre-run with --yes to write the file and restart the service");
    writeFileSync(p.path, p.content);
    log(`wrote ${p.path}`);
    deps.sh(p.unload[0]!);
    // fails when the container is already stopped or the services are down; the service starts both
    deps.sh(c.plan.stop, { timeoutMs: 60_000 });
    loadService(p.load);
    log(`service running; it starts Apple's container services, then ${c.plan.attach.join(" ")}. Check with: relay work status`);
  }

  function installOrRemove(o: WorkOptions): void {
    if (o.lanes) assertBuiltinLanes(list(o.lanes));
    const p = plan(o, deps);
    if (o.uninstall) {
      console.log(`would remove ${p.path}${existsSync(p.path) ? "" : " (not present)"}`);
      for (const w of p.unload) console.log(`would run    ${w.join(" ")}`);
      if (!o.yes) return console.log("\nre-run with --yes to stop the service and remove the file");
      for (const w of p.unload) {
        const r = deps.sh(w);
        log(`${r.ok ? "ran" : "failed"}: ${w.join(" ")}${r.ok || !r.out ? "" : ` (${r.out.split("\n")[0]})`}`);
      }
      if (existsSync(p.path)) rmSync(p.path);
      log(`removed ${p.path}`);
      return;
    }
    console.log(`would write ${p.path}:\n`);
    console.log(p.content.replace(/^/gm, "    "));
    if (o.sandbox === false) console.log(`WARNING     the service will run the Claude lane's Bash without Claude Code's OS sandbox (--no-sandbox is baked in; label ${NO_SANDBOX_LABEL})`);
    for (const w of p.load) console.log(`would run   ${w.join(" ")}`);
    console.log(`log file    ${p.logPath}`);
    if (deps.platform === "darwin") console.log("note        a LaunchAgent runs while this user is logged in; enable automatic login or keep a session open on a machine that must stay available");
    if (!o.yes) return console.log("\nre-run with --yes to write the file and start the service");
    mkdirSync(dirname(p.path), { recursive: true });
    mkdirSync(dirname(p.logPath), { recursive: true });
    writeFileSync(p.path, p.content);
    log(`wrote ${p.path}`);
    // a reload: stop the previous registration first so bootstrap does not refuse the duplicate
    if (deps.platform === "darwin") deps.sh(p.unload[0]!);
    loadService(p.load);
    log(`service running; follow it with: tail -f ${p.logPath}; check with: relay work status`);
  }

  /**
   * Load the service. On macOS a LaunchAgent belongs in the user's `gui/<uid>` domain, which only exists while that
   * user has a desktop session; over SSH with nobody logged in on screen, bootstrap fails with "Input/output error",
   * so the `user/<uid>` domain is tried next (it runs without a desktop but ends with the SSH login session unless
   * the user is logged in). Says which domain took it.
   */
  function loadService(load: string[][], opts: { tolerateLoaded?: boolean } = {}): void {
    for (const w of load) {
      const r = deps.sh(w);
      if (r.ok) {
        log(`ran ${w.join(" ")}`);
        continue;
      }
      if (opts.tolerateLoaded && /already|in progress|service already loaded/i.test(r.out)) continue;
      const guiIdx = w.findIndex((a) => /^gui\/\d+$/.test(a));
      if (deps.platform === "darwin" && guiIdx >= 0) {
        const alt = [...w];
        alt[guiIdx] = w[guiIdx]!.replace(/^gui\//, "user/");
        const r2 = deps.sh(alt);
        if (r2.ok) {
          log(`ran ${alt.join(" ")}`);
          console.log(`note        loaded into the user domain: no desktop session for this user (SSH?). It runs while this login lasts; log in on the Mac's screen (or enable automatic login) and re-run relay work --install --yes for the gui domain, which survives logouts.`);
          continue;
        }
        throw new Error(`${w.join(" ")} failed: ${r.out.split("\n")[0] ?? ""} (and user domain: ${r2.out.split("\n")[0] ?? ""}); log in on the Mac's screen as this user once, then re-run`);
      }
      throw new Error(`${w.join(" ")} failed: ${r.out.split("\n")[0] ?? ""}`);
    }
  }

  /**
   * `relay work --isolation container --install`: image, volume, container, `relay setup --site` inside, the service.
   * Everything is printed first; --yes does it. `--uninstall` removes the service and the container, never the volume.
   */
  function containerInstallOrRemove(o: WorkOptions): void {
    if (!o.uninstall) return containerInstall(o, "install");
    const { bin, service, stateNow } = containerHost();
    console.log(`would remove ${service.path}${existsSync(service.path) ? "" : " (not present)"}`);
    for (const w of service.unload) console.log(`would run    ${w.join(" ")}`);
    if (stateNow.exists) {
      console.log(`would run    ${bin} stop ${CONTAINER_NAME}`);
      console.log(`would run    ${bin} delete ${CONTAINER_NAME}`);
    } else console.log(`             (no ${CONTAINER_NAME} container)`);
    console.log(`keeps        the ${CONTAINER_VOLUME} volume with the logins inside; delete it with: container volume delete ${CONTAINER_VOLUME}`);
    if (!o.yes) return console.log("\nre-run with --yes to stop the service and remove the container");
    for (const w of service.unload) {
      const r = deps.sh(w);
      log(`${r.ok ? "ran" : "failed"}: ${w.join(" ")}${r.ok || !r.out ? "" : ` (${r.out.split("\n")[0]})`}`);
    }
    if (existsSync(service.path)) {
      rmSync(service.path);
      log(`removed ${service.path}`);
    }
    if (stateNow.exists) {
      for (const w of [[bin, "stop", CONTAINER_NAME], [bin, "delete", CONTAINER_NAME]]) {
        const r = deps.sh(w, { timeoutMs: 60_000 });
        log(`${r.ok ? "ran" : "failed"}: ${w.join(" ")}${r.ok || !r.out ? "" : ` (${r.out.split("\n")[0]})`}`);
      }
    }
    log(`the ${CONTAINER_VOLUME} volume is kept (logins); container volume delete ${CONTAINER_VOLUME} removes it`);
  }

  /** The Mac side of the container tier: the `container` CLI with its services up, the service plan, the container's row. */
  function containerHost() {
    if (inContainer()) throw new Error("already inside the relay container; run this on the Mac");
    const bin = deps.onPath("container");
    if (!bin) throw new Error("Apple's container CLI is not on PATH. Install it from https://github.com/apple/container/releases, then: container system start");
    if (!servicesUp(deps.sh([bin, "system", "status"]))) throw new Error("container services are not running; run: container system start");
    const service = plan({ jobs: "1" }, deps, bin);
    const listJson = deps.sh([bin, "list", "--all", "--format", "json"]).out;
    return { bin, service, listJson, stateNow: containerStateFrom(listJson) };
  }

  /**
   * Inside a running container: does the site accept the token in the volume, and what does `relay doctor` there say
   * about the logins? Both are read-only probes. The site is asked (`relay whoami --json` inside), because a token
   * file is in the volume all the same when its grant was revoked; `site` is undefined when the check gave no answer
   * (a relay inside from before `whoami`, or an exec that failed), which is not a verdict. Doctor exits 1 while a
   * login is missing and its report is still the answer.
   */
  function probeInside(c: ContainerPlan): { site: SiteTokenCheck | undefined; doctor: string } {
    const site = parseSiteTokenCheck(deps.sh(c.siteCheck, { timeoutMs: 60_000 }).out);
    const doctor = deps.sh(c.doctor, { timeoutMs: 120_000 }).out;
    return { site, doctor };
  }

  /** `site:` as `relay work container status` and `login` print it: what the site said about the token in the volume, and the fix. */
  function siteLine(s: SiteTokenCheck | undefined): string {
    if (!s) return "site:      unknown (relay whoami inside gave no answer; relay work container update --yes brings a relay that has it)";
    if (s.state === "accepted") return `site:      joined as ${s.name} (${s.site} accepts the token in the volume)`;
    if (s.state === "refused") return `site:      NOT joined: ${s.site} refuses the token in the volume (${s.detail}); the worker runs without relay's memory until it joins again: ${CONTAINER_SITE_LOGIN_COMMAND}`;
    if (s.state === "unreachable") return `site:      ${s.site} gave no answer from inside (${s.detail}); the token in the volume is kept`;
    return `site:      none${s.site ? ` (${s.detail})` : ""}; the worker needs only its Vercel login for the board, and joins a hosted relay with: ${CONTAINER_SITE_LOGIN_COMMAND}`;
  }

  /** The login sequence for the operator, with the logins the volume already holds marked kept. */
  function printLogins(indent: string, doctorText: string | undefined, intro: string): void {
    const { steps, allKept } = containerLoginSteps(doctorText);
    if (allKept) return console.log(`logins      kept in the volume: ${steps.filter((s) => s.kept).map((s) => s.login).join(", ")} (relay doctor inside)`);
    console.log(intro);
    console.log(`${indent}${CONTAINER_LOGIN_COMMAND.padEnd(36)} ${CONTAINER_LOGIN_COMMAND_WHY}`);
    console.log(`${indent}or by hand, inside, in this order:`);
    for (const s of steps) console.log(`${indent}  ${s.cmd.padEnd(34)} ${s.kept ? "kept (already in the volume)" : s.why}`);
    if (doctorText === undefined) console.log(`${indent}(the logins already in the volume are kept; relay work container status says which)`);
  }

  /**
   * `relay work --isolation container --install` and `relay work container update`, one flow: build the image, keep or
   * create the volume, replace the container, join the site inside unless the site accepts the token in the volume
   * (none there, or one the site refuses: both run the device flow; a site that gives no answer does not), print the
   * logins still to make, install the service. `update` carries the running container's arguments, environment and
   * size over, so a `git pull` or a package upgrade is one command, and no new device flow while the token works.
   */
  function containerInstall(o: WorkOptions, mode: "install" | "update"): void {
    if (o.lanes) assertBuiltinLanes(list(o.lanes));
    const { bin, service, listJson, stateNow } = containerHost();
    const host = hostname();
    const rp = runtimePaths();
    const context = join(relayHome(), "container");
    const previous = mode === "update" ? containerSettingsFrom(listJson) : undefined;
    if (mode === "update" && !previous) throw new Error(`no ${CONTAINER_NAME} container to update; create one with: relay work --isolation container --install`);
    const workerName = o.name ?? previous?.workerName ?? containerWorkerName(host);
    const site = o.site ?? readSiteConfig().site;
    // the host's passthrough environment, over what the container has now on an update
    const env: Record<string, string> = { ...(previous?.env ?? {}) };
    for (const k of CONTAINER_PASSTHROUGH_ENV) if (process.env[k]) env[k] = process.env[k]!;
    // the inner worker gets its name from the environment; the rest of the arguments ride along (`--no-sandbox` inside
    // means the allowlist alone, advertised as sandbox:container); an update keeps the ones baked in today
    const { name: _name, ...rest } = o;
    void _name;
    const args = previous ? previous.args : bakedArgs(rest);
    const image = `${CONTAINER_IMAGE}:${version}`;
    const cpus = o.cpus === undefined ? previous?.cpus : Number(o.cpus);
    if (cpus !== undefined && (!Number.isInteger(cpus) || cpus < 1)) throw new Error(`--cpus: '${o.cpus}' is not a whole number`);
    const memory = o.memory ?? previous?.memory;
    if (memory !== undefined && !/^\d+[KMGT]?$/i.test(memory)) throw new Error(`--memory: '${o.memory}' is not a size such as 4G or 2048M`);
    const c = containerPlan({
      bin,
      image,
      context,
      ...(rp.layout === "package" ? { relaySpec: `@kyleroche/relay@${version}` } : {}),
      ...(o.invite ? { invite: o.invite } : {}),
      workerName,
      host: previous?.host ?? host,
      args,
      env,
      ...(memory ? { memory } : {}),
      ...(cpus !== undefined ? { cpus } : {}),
    });
    const volumes = deps.sh([bin, "volume", "list"]).out;
    const haveVolume = new RegExp(`^${CONTAINER_VOLUME}\\b`, "m").test(volumes);
    const serviceInstalled = existsSync(service.path);
    // what the volume holds can be asked about now only while the container runs; otherwise it is asked after the recreate
    const now = stateNow.running ? probeInside(c) : undefined;
    // the site a join inside asks: the one named here or this Mac's, else the one the volume's own token is for
    const joinSite = (inside: SiteTokenCheck | undefined) => site ?? inside?.site;
    const carried = previous ? [previous.args.length ? previous.args.join(" ") : "", ...Object.keys(previous.env), previous.memory ? `--memory ${previous.memory}` : "", previous.cpus ? `--cpus ${previous.cpus}` : ""].filter(Boolean) : [];

    console.log(`image       ${image}: ${rp.layout === "checkout" ? "relay built from this checkout (pnpm --filter @kyleroche/relay build, npm pack into the context)" : `relay from npm (@kyleroche/relay@${version})`}`);
    console.log(`context     ${context} (Dockerfile and relay-entry from ${rp.containerDir})`);
    console.log(`would run   ${c.build.join(" ")}${stateNow.image ? `  (${CONTAINER_NAME} runs ${stateNow.image}${stateNow.image === image ? ", same tag: the build replaces it" : ""}; the old image stays until the new one is built)` : ""}`);
    console.log(`would run   ${c.volumeCreate.join(" ")}${haveVolume ? "  (exists; kept, with its logins)" : ""}`);
    if (serviceInstalled) console.log(`would run   ${service.unload[0]!.join(" ")}  (the service, so it does not restart the container while it is replaced)`);
    if (stateNow.exists) console.log(`would run   ${c.stop.join(" ")}; ${c.remove.join(" ")}  (recreated from the new image with today's flags; the volume keeps the logins)`);
    console.log(`would run   ${c.create.join(" ")}${carried.length ? `  (carried over: ${carried.join(", ")})` : ""}`);
    console.log(`would run   ${c.start.join(" ")}`);
    console.log(`would run   ${c.siteCheck.join(" ")}  (asks the site whether it accepts the token in the volume; only then is there no device flow)`);
    {
      const s = now?.site;
      const target = joinSite(s);
      const join = (why: string) => console.log(`would run   ${c.join(target!).join(" ")}  (interactive: the device flow prints its code here${why})`);
      if (s?.state === "accepted") console.log(`site        joined as ${s.name} (kept: ${s.site} accepts the token in the volume)`);
      else if (s?.state === "unreachable") console.log(`site        ${s.site} gives no answer from inside (${s.detail}): the token in the volume is kept, and no device flow runs unless the site refuses it after the recreate`);
      else if (s?.state === "refused") {
        console.log(`site        NOT joined: the token is in the volume but ${s.site} refuses it (${s.detail})`);
        join(", to approve this machine again");
      } else if (!target) console.log(`site        none in the volume yet${s ? "" : " as far as this Mac can tell"}: pass --site <url> (or put this Mac in site mode) and relay setup --site runs inside`);
      else join(s ? "" : "; skipped when the site accepts the token in the volume");
    }
    console.log(`would run   ${c.stop.join(" ")}  (the service attaches to a stopped container)`);
    console.log(`would write ${service.path}:\n`);
    console.log(service.content.replace(/^/gm, "    "));
    for (const w of service.load) console.log(`would run   ${w.join(" ")}`);
    console.log(`log file    ${service.logPath} (the container's output; inside: ${CONTAINER_NAME}:${CONTAINER_RELAY_HOME}/work.log)`);
    printLogins("              ", now?.doctor, "then        log in inside:");
    if (deps.platform === "darwin") console.log("note        a LaunchAgent runs while this user is logged in; enable automatic login or keep a session open on a machine that must stay available");
    if (!o.yes) return console.log(`\nre-run with --yes to ${mode === "update" ? "rebuild the image, recreate the container and restart the service" : "build the image, create the container and install the service"}`);

    // 1. the build context: the shipped Dockerfile and entry script, plus this checkout's tarball when relay runs from one
    rmSync(context, { recursive: true, force: true });
    mkdirSync(context, { recursive: true });
    for (const f of ["Dockerfile", "relay-entry"]) copyFileSync(join(rp.containerDir, f), join(context, f));
    if (rp.layout === "checkout") {
      log("building @kyleroche/relay from this checkout for the image…");
      if (deps.run(["pnpm", "--filter", "@kyleroche/relay", "build"], { cwd: rp.root }) !== 0) throw new Error("pnpm --filter @kyleroche/relay build failed");
      if (deps.run(["npm", "pack", "--ignore-scripts", "--pack-destination", context], { cwd: join(rp.root, "packages", "cli") }) !== 0) throw new Error("npm pack failed");
    }
    // 2. the image; the container keeps running on the old one until this succeeds
    log(`building ${image} (a minute or two the first time)…`);
    if (deps.run(c.build) !== 0) throw new Error(`${bin} build failed; ${CONTAINER_NAME} is untouched`);
    // 3. the volume (kept across rebuilds: it holds the logins)
    if (!haveVolume) {
      const r = deps.sh(c.volumeCreate, { timeoutMs: 60_000 });
      if (!r.ok) throw new Error(`${c.volumeCreate.join(" ")} failed: ${r.out.split("\n")[0] ?? ""}`);
      log(`created volume ${CONTAINER_VOLUME}`);
    } else log(`volume ${CONTAINER_VOLUME} exists; kept`);
    // 4. the container, replacing an older one (the service is unloaded first so it does not fight the recreate)
    if (serviceInstalled) deps.sh(service.unload[0]!);
    if (stateNow.exists) {
      deps.sh(c.stop, { timeoutMs: 60_000 });
      const r = deps.sh(c.remove, { timeoutMs: 60_000 });
      if (!r.ok) throw new Error(`${c.remove.join(" ")} failed: ${r.out.split("\n")[0] ?? ""}`);
      log(`removed the previous ${CONTAINER_NAME}${stateNow.image ? ` (${stateNow.image})` : ""}`);
    }
    {
      const r = deps.sh(c.create, { timeoutMs: 120_000 });
      if (!r.ok) throw new Error(`${bin} create failed: ${r.out.split("\n")[0] ?? ""}`);
      log(`created ${CONTAINER_NAME} from ${image} (worker ${workerName}, volume ${CONTAINER_VOLUME} at ${CONTAINER_HOME}, no host mounts)`);
    }
    // 5. start it so exec can reach it; ask the site about the token in the volume and join inside unless it accepts
    // it; read the logins; stop it for the service to attach
    {
      const r = deps.sh(c.start, { timeoutMs: 120_000 });
      if (!r.ok) throw new Error(`${bin} start failed: ${r.out.split("\n")[0] ?? ""}`);
    }
    let after = probeInside(c);
    // said again under the last lines, where it is read: a worker that is not joined runs without relay's memory
    let notJoined: string | undefined;
    {
      const s = after.site;
      const target = joinSite(s);
      if (s?.state === "accepted") log(`site: joined as ${s.name} (kept: ${s.site} accepts the token in the volume)`);
      else if (!s) log(`site: could not ask inside whether the site accepts the token (${c.siteCheck.slice(-3).join(" ")} gave no answer); nothing was changed. Check with: relay work container status`);
      else if (s.state === "unreachable") log(`site: ${s.site} gave no answer from inside (${s.detail}); the token in the volume is kept and no new approval is asked for. Check with: relay work container status`);
      else if (!target) log(`site: none. The worker inside needs only its Vercel login for the board; it runs without relay's memory until it joins a hosted relay (relay work container shell, then relay setup --site <url>)`);
      else {
        if (s.state === "refused") log(`site: the token is in the volume but ${s.site} refuses it (${s.detail}); this machine has to be approved again`);
        log(`joining ${target} from inside the container (approve the code it prints)…`);
        const setupCode = deps.run(c.join(target));
        after = probeInside(c);
        if (after.site?.state === "accepted") log(`site: joined as ${after.site.name}`);
        else {
          notJoined = `${CONTAINER_NAME} is NOT joined to ${target} (${setupCode !== 0 ? `relay setup --site inside exited ${setupCode}` : (after.site?.detail ?? "the site was not asked")}): the worker runs without relay's memory until it is. Join with: ${CONTAINER_SITE_LOGIN_COMMAND}`;
          log(`site: ${notJoined}`);
        }
      }
    }
    deps.sh(c.stop, { timeoutMs: 60_000 });
    // 6. the service that keeps the container running
    mkdirSync(dirname(service.path), { recursive: true });
    mkdirSync(dirname(service.logPath), { recursive: true });
    writeFileSync(service.path, service.content);
    log(`wrote ${service.path}`);
    loadService(service.load);
    console.log(`\n${CONTAINER_NAME} is running ${image} as worker ${workerName}.`);
    if (notJoined) console.log(`\n${notJoined}`);
    printLogins("  ", after.doctor, "Log in inside:\n");
    console.log(`\nThe logins land in the ${CONTAINER_VOLUME} volume, never on this Mac's home. Check with: relay work container status; the worker's log: relay work container logs -f`);
  }
}
