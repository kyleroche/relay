/**
 * The service file that keeps `relay work` running on a machine (docs/WORKERS.md "Run it as a service"): a LaunchAgent
 * on macOS (user context, so the vendor CLIs find their keychain logins), a systemd user unit on Linux. Pure: it
 * returns the path, the content and the commands; `relay work --install` prints them and writes with --yes.
 *
 * With `isolation: container` the service keeps the `relay-work` container running instead: it runs
 * `container start --attach relay-work`, which returns when the worker inside exits, and KeepAlive starts it again.
 * On macOS it first starts Apple's container services (`container system start`), which nothing else brings back
 * after a restart of the Mac.
 */
import { join } from "node:path";
import { CONTAINER_NAME } from "./container.ts";

export const SERVICE_LABEL = "house.kyro.relay.work";
export const SYSTEMD_UNIT = "relay-work.service";

export interface ServiceSpec {
  platform: "darwin" | "linux";
  /** The node binary and the argv that runs the relay CLI (`runtimePaths().cliArgv`). */
  node: string;
  cliArgv: string[];
  /** Extra `relay work` arguments baked into the service (`--lanes claude,codex`, `--jobs 2`). */
  args?: string[];
  /** relay's home: the log file lives there as work.log. */
  home: string;
  userHome: string;
  /** PATH the service runs with (the CLIs' install directories). */
  path: string;
  env?: Record<string, string>;
  uid?: number;
  /** Container mode: the service starts the container services and runs `<bin> start --attach <name>` instead of `relay work` (docs/WORKERS.md, "Isolation"). */
  isolation?: { kind: "container"; bin: string; name?: string };
}

export interface ServicePlan {
  path: string;
  content: string;
  logPath: string;
  /** Shell words that start the service after the file is written. */
  load: string[][];
  /** Shell words that stop and forget it. */
  unload: string[][];
  /** Shell words that print whether it is loaded. */
  status: string[];
}

/**
 * What the container-mode LaunchAgent runs, as `/bin/sh -c <this> <container bin> <container name>`: start Apple's
 * container services, then become `container start --attach <name>`.
 *
 * The services are a launchd job of their own that `container system start` registers for the login session only, so
 * after a restart of the Mac nothing registers them again and every `container start` fails with "XPC connection
 * error: Connection invalid" until somebody runs it by hand. Run while they are already up it changes nothing (the
 * registration is refused as a duplicate, the API server is pinged and it returns; about 30 ms, read in the 1.5.0
 * source and measured). It asks one question, whether to download a kernel when none is installed, and
 * `--disable-kernel-install` answers it with no: a container that exists already has its kernel, and a service must
 * not wait for a keyboard or download one unasked. Its output reaches the log only when it fails; either way the
 * attach follows, and its own error is what KeepAlive retries.
 *
 * The binary and the name are positional parameters ($0, $1), so no path is ever quoted into the script.
 */
export const CONTAINER_SERVICE_SCRIPT =
  'out=$("$0" system start --disable-kernel-install </dev/null 2>&1) || printf \'relay: container system start failed: %s\\n\' "$out"; exec "$0" start --attach "$1"';

/** The LaunchAgent's ProgramArguments in container mode. */
export function containerServiceArgv(bin: string, name: string = CONTAINER_NAME): string[] {
  return ["/bin/sh", "-c", CONTAINER_SERVICE_SCRIPT, bin, name];
}

/**
 * What an installed service file runs, read back from its text: host mode (relay itself) or container mode (it
 * attaches to the container), and for container mode whether it starts the container services first. A file written
 * before relay did that still works until the Mac restarts.
 */
export function serviceFileShape(text: string): { mode: "host" | "container"; startsContainerSystem: boolean } {
  const mode = /--attach/.test(text) ? "container" : "host";
  return { mode, startsContainerSystem: mode === "container" && /system start/.test(text) };
}

/**
 * What launchd holds for the LaunchAgent, read from the result of the plan's `status` command
 * (`launchctl print gui/<uid>/<label>`):
 *
 * - `loaded`: the service is registered. That includes one that was booted out and is still exiting.
 * - `absent`: the gui domain exists and has no such service ("Could not find service …", exit 113).
 * - `no-session`: there is no gui domain, so this user has no desktop session ("Could not find domain for user gui:
 *   <uid>", exit 112): an SSH login on a Mac nobody is logged in to on screen.
 * - `unknown`: launchctl failed some other way.
 */
export type LaunchdState = "loaded" | "absent" | "no-session" | "unknown";

export function launchdState(r: { ok: boolean; out: string }): LaunchdState {
  if (r.ok) return "loaded";
  if (/could not find service/i.test(r.out)) return "absent";
  if (/could not find domain/i.test(r.out)) return "no-session";
  return "unknown";
}

/**
 * Replacing a loaded LaunchAgent. `launchctl bootout` returns while the old process is still exiting (a worker ends
 * its claims first), and until launchd has dropped the label, a bootstrap of the same label fails with "5:
 * Input/output error", in the gui domain and in the user domain alike. So an install polls `status` after the
 * bootout until the service is `absent`. launchd kills a job that has not exited 20 s after its SIGTERM (the default
 * ExitTimeOut, which the plist does not change), so the wait is bounded a little above that.
 */
export const SERVICE_STOP_WAIT_MS = 30_000;
export const SERVICE_STOP_POLL_MS = 500;
/** A bootstrap that fails while the user does have a desktop session is tried again this many times, this far apart. */
export const SERVICE_LOAD_RETRIES = 5;
export const SERVICE_LOAD_RETRY_MS = 1_000;

const xml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function servicePlan(spec: ServiceSpec): ServicePlan {
  const logPath = join(spec.home, "work.log");
  const container = spec.isolation?.kind === "container" ? spec.isolation : undefined;
  // container mode: the worker's own arguments and environment were baked into the container at create time; the
  // service only needs the `container` CLI, which keeps its state under the user's home. Only macOS has Apple's
  // `container` and its services to start; the systemd unit runs the attach alone.
  const name = container?.name ?? CONTAINER_NAME;
  const argv = !container ? [spec.node, ...spec.cliArgv, "work", ...(spec.args ?? [])] : spec.platform === "darwin" ? containerServiceArgv(container.bin, name) : [container.bin, "start", "--attach", name];
  const env: Record<string, string> = container ? { PATH: spec.path, HOME: spec.userHome } : { PATH: spec.path, HOME: spec.userHome, RELAY_HOME: spec.home, ...(spec.env ?? {}) };
  if (spec.platform === "darwin") {
    const uid = spec.uid ?? 501;
    const path = join(spec.userHome, "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`);
    const content = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      "<dict>",
      `  <key>Label</key><string>${SERVICE_LABEL}</string>`,
      "  <key>ProgramArguments</key>",
      "  <array>",
      ...argv.map((a) => `    <string>${xml(a)}</string>`),
      "  </array>",
      "  <key>EnvironmentVariables</key>",
      "  <dict>",
      ...Object.entries(env).flatMap(([k, v]) => [`    <key>${xml(k)}</key><string>${xml(v)}</string>`]),
      "  </dict>",
      `  <key>WorkingDirectory</key><string>${xml(spec.userHome)}</string>`,
      "  <key>RunAtLoad</key><true/>",
      "  <key>KeepAlive</key><true/>",
      "  <key>ThrottleInterval</key><integer>30</integer>",
      "  <key>ProcessType</key><string>Background</string>",
      `  <key>StandardOutPath</key><string>${xml(logPath)}</string>`,
      `  <key>StandardErrorPath</key><string>${xml(logPath)}</string>`,
      "</dict>",
      "</plist>",
      "",
    ].join("\n");
    return {
      path,
      content,
      logPath,
      load: [["launchctl", "bootstrap", `gui/${uid}`, path]],
      unload: [["launchctl", "bootout", `gui/${uid}/${SERVICE_LABEL}`]],
      status: ["launchctl", "print", `gui/${uid}/${SERVICE_LABEL}`],
    };
  }
  const path = join(spec.userHome, ".config", "systemd", "user", SYSTEMD_UNIT);
  const quote = (a: string) => (/^[\w./:=-]+$/.test(a) ? a : `"${a.replace(/(["\\$])/g, "\\$1")}"`);
  const content = [
    "[Unit]",
    container ? `Description=relay worker: keeps the ${name} container running` : "Description=relay worker: runs claimed tasks with this machine's own CLI logins",
    "After=network-online.target",
    "",
    "[Service]",
    `ExecStart=${argv.map(quote).join(" ")}`,
    `WorkingDirectory=${spec.userHome}`,
    ...Object.entries(env).map(([k, v]) => `Environment=${quote(`${k}=${v}`)}`),
    "Restart=always",
    "RestartSec=30",
    `StandardOutput=append:${logPath}`,
    `StandardError=append:${logPath}`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
  return {
    path,
    content,
    logPath,
    load: [
      ["systemctl", "--user", "daemon-reload"],
      ["systemctl", "--user", "enable", "--now", SYSTEMD_UNIT],
    ],
    unload: [
      ["systemctl", "--user", "disable", "--now", SYSTEMD_UNIT],
      ["systemctl", "--user", "daemon-reload"],
    ],
    status: ["systemctl", "--user", "is-active", SYSTEMD_UNIT],
  };
}
