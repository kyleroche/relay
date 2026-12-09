/**
 * What a worker machine is made of (docs/WORKERS.md): the state a worker's row reads as, `claimed` in the task fold,
 * the service files, the container plan and the container login helpers.
 */
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTAINER_SERVICE_SCRIPT, containerServiceArgv, serviceFileShape, servicePlan } from "../src/work/service.ts";
import { fxLoginWords, isLoginProvider, LOGIN_PROVIDERS, loginDonePage, manualLoginSteps, OAUTH_PROVIDERS, parseLoginCallback, parseLoginUrl, replayUrl } from "../src/work/login.ts";
import {
  CONTAINER_LOGIN_COMMAND,
  CONTAINER_LOGIN_STEPS,
  CONTAINER_NAME,
  CONTAINER_VOLUME,
  containerLoginSteps,
  containerPlan,
  containerSettingsFrom,
  containerStateFrom,
  containerWorkerName,
  fmtMemory,
  imageStatus,
  lanesFromDoctorOutput,
  loginStatesFromDoctorOutput,
 currentWorkArgs } from "../src/work/container.ts";
import { parseSiteTokenCheck, siteCheckExitCode } from "../src/client/check.ts";

describe("service files", () => {
  const base = { node: "/opt/node/bin/node", cliArgv: ["/usr/lib/relay/dist/relay.js"], home: "/Users/relay/.harness", userHome: "/Users/relay", path: "/opt/node/bin:/usr/bin:/bin", uid: 502 } as const;
  it("macOS: a LaunchAgent in the user's context with the log under RELAY_HOME", () => {
    const p = servicePlan({ ...base, platform: "darwin", args: ["--lanes", "claude,codex"] });
    expect(p.path).toBe("/Users/relay/Library/LaunchAgents/house.kyro.relay.work.plist");
    expect(p.content).toContain("<string>/opt/node/bin/node</string>");
    expect(p.content).toContain("<string>/usr/lib/relay/dist/relay.js</string>");
    expect(p.content).toContain("<string>work</string>");
    expect(p.content).toContain("<string>claude,codex</string>");
    expect(p.content).toContain("<key>KeepAlive</key><true/>");
    expect(p.content).toContain("<key>StandardOutPath</key><string>/Users/relay/.harness/work.log</string>");
    expect(p.content).toContain("<key>RELAY_HOME</key><string>/Users/relay/.harness</string>");
    expect(p.load).toEqual([["launchctl", "bootstrap", "gui/502", p.path]]);
    expect(p.unload[0]).toEqual(["launchctl", "bootout", "gui/502/house.kyro.relay.work"]);
  });
  it("Linux: a systemd user unit that restarts and appends to the log", () => {
    const p = servicePlan({ ...base, platform: "linux", userHome: "/home/relay", home: "/home/relay/.harness" });
    expect(p.path).toBe("/home/relay/.config/systemd/user/relay-work.service");
    expect(p.content).toContain("ExecStart=/opt/node/bin/node /usr/lib/relay/dist/relay.js work");
    expect(p.content).toContain("Restart=always");
    expect(p.content).toContain("StandardOutput=append:/home/relay/.harness/work.log");
    expect(p.content).toContain("Environment=PATH=/opt/node/bin:/usr/bin:/bin");
    expect(p.content).toContain("Environment=RELAY_HOME=/home/relay/.harness");
    expect(p.load.at(-1)).toEqual(["systemctl", "--user", "enable", "--now", "relay-work.service"]);
  });
  it("container mode, macOS: the LaunchAgent starts the container services, then keeps `container start --attach relay-work` alive, and runs no relay itself", () => {
    const p = servicePlan({ ...base, platform: "darwin", args: ["--lanes", "claude"], isolation: { kind: "container", bin: "/usr/local/bin/container" } });
    expect(p.path).toBe("/Users/relay/Library/LaunchAgents/house.kyro.relay.work.plist");
    const unxml = (x: string) => x.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    const argv = [...p.content.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => unxml(m[1]!));
    expect(argv.slice(1, 6)).toEqual(["/bin/sh", "-c", CONTAINER_SERVICE_SCRIPT, "/usr/local/bin/container", "relay-work"]);
    expect(argv.slice(1, 6)).toEqual(containerServiceArgv("/usr/local/bin/container"));
    // never a question under launchd: no kernel download is offered and stdin is empty
    expect(CONTAINER_SERVICE_SCRIPT).toContain('"$0" system start --disable-kernel-install </dev/null');
    expect(CONTAINER_SERVICE_SCRIPT).toMatch(/exec "\$0" start --attach "\$1"$/);
    expect(serviceFileShape(p.content)).toEqual({ mode: "container", startsContainerSystem: true });
    expect(p.content).not.toContain("/opt/node/bin/node");
    expect(p.content).not.toContain("<string>work</string>");
    expect(p.content).not.toContain("claude"); // the worker's arguments live in the container, not the service
    expect(p.content).toContain("<key>KeepAlive</key><true/>");
    expect(p.content).toContain("<key>HOME</key><string>/Users/relay</string>");
    expect(p.content).not.toContain("RELAY_HOME"); // the container has its own
    expect(p.content).toContain("<key>StandardOutPath</key><string>/Users/relay/.harness/work.log</string>");
    expect(p.load).toEqual([["launchctl", "bootstrap", "gui/502", p.path]]);
  });
  describe("the container-mode script, run by /bin/sh against a stand-in `container`", () => {
    /** A `container` that logs its arguments, fails `system start` when told to, and reports whether stdin is empty. */
    const run = (systemStart: "ok" | "fails") => {
      const dir = mkdtempSync(join(tmpdir(), "relay service script "));
      const bin = join(dir, "container");
      const calls = join(dir, "calls");
      writeFileSync(
        bin,
        ['#!/bin/sh', `echo "$*" >> "${calls}"`, 'if [ "$1" = system ]; then', '  if read -r line; then echo "stdin was not empty" >> "' + calls + '"; fi', '  echo "Launching container-apiserver..."', `  ${systemStart === "fails" ? 'echo "apiserver did not answer" >&2; exit 1' : "exit 0"}`, "fi", 'echo "attached to $3"', ""].join("\n"),
      );
      chmodSync(bin, 0o755);
      try {
        const r = spawnSync(containerServiceArgv(bin)[0]!, containerServiceArgv(bin).slice(1), { encoding: "utf8", input: "y\n" });
        return { out: r.stdout + r.stderr, status: r.status, calls: readFileSync(calls, "utf8").trim().split("\n") };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    it("starts the services first, without a word in the log, then attaches", () => {
      const r = run("ok");
      expect(r.calls).toEqual(["system start --disable-kernel-install", "start --attach relay-work"]);
      expect(r.out).toBe("attached to relay-work\n");
      expect(r.status).toBe(0);
    });
    it("logs why the services did not start and attaches all the same, so the attach's own error is what gets retried", () => {
      const r = run("fails");
      expect(r.calls).toEqual(["system start --disable-kernel-install", "start --attach relay-work"]);
      expect(r.out).toBe("relay: container system start failed: Launching container-apiserver...\napiserver did not answer\nattached to relay-work\n");
    });
  });
  it("reads back what an installed service file runs", () => {
    expect(serviceFileShape(servicePlan({ ...base, platform: "darwin" }).content)).toEqual({ mode: "host", startsContainerSystem: false });
    // a LaunchAgent from before relay started the services itself
    expect(serviceFileShape("<string>/usr/local/bin/container</string>\n<string>start</string>\n<string>--attach</string>\n<string>relay-work</string>")).toEqual({ mode: "container", startsContainerSystem: false });
  });
  it("container mode, Linux: the unit's ExecStart is the container command", () => {
    const p = servicePlan({ ...base, platform: "linux", userHome: "/home/relay", home: "/home/relay/.harness", isolation: { kind: "container", bin: "/usr/bin/container" } });
    expect(p.content).toContain("ExecStart=/usr/bin/container start --attach relay-work");
    expect(p.content).toContain("Description=relay worker: keeps the relay-work container running");
    expect(p.content).toContain("Restart=always");
    expect(p.content).not.toContain("RELAY_HOME");
  });
});

describe("container plan (relay work --isolation container)", () => {
  const spec = { bin: "/usr/local/bin/container", image: "relay-worker:0.1.0", context: "/Users/kyle/.harness/container", workerName: "mac-container", host: "mac.local" };
  it("names the worker after the host", () => {
    expect(containerWorkerName("Studio.local")).toBe("studio-container");
    expect(containerWorkerName("mac")).toBe("mac-container");
  });
  it("creates relay-work on the named volume with no host mounts, the runtime masks off, and the worker identity in the environment", () => {
    const p = containerPlan({ ...spec, args: ["--lanes", "claude,codex"], env: { RELAY_LANE_ALLOWED_DOMAINS: "pkg.example" } });
    expect(p.build).toEqual(["/usr/local/bin/container", "build", "--pull", "--no-cache", "--tag", "relay-worker:0.1.0", "/Users/kyle/.harness/container"]);
    expect(p.volumeCreate).toEqual(["/usr/local/bin/container", "volume", "create", CONTAINER_VOLUME]);
    expect(p.create.slice(0, 4)).toEqual(["/usr/local/bin/container", "create", "--name", CONTAINER_NAME]);
    expect(p.create).toContain(`${CONTAINER_VOLUME}:/home/relay`);
    expect(p.create.join(" ")).toContain("--publish 127.0.0.1:3000:3000 --publish 127.0.0.1:1455:1455 --masked-path NONE --read-only-path NONE --memory 4G --cpus 4");
    expect(containerPlan({ ...spec, memory: "8G", cpus: 6 }).create.join(" ")).toContain("--memory 8G --cpus 6");
    expect(p.create.join(" ")).toContain("--env RELAY_HOME=/home/relay/.harness");
    expect(p.create.join(" ")).toContain("--env RELAY_ISOLATION=container");
    expect(p.create.join(" ")).toContain("--env RELAY_WORKER_NAME=mac-container");
    expect(p.create.join(" ")).toContain("--env RELAY_WORKER_HOST=mac.local");
    expect(p.create.join(" ")).toContain("--env RELAY_LANE_ALLOWED_DOMAINS=pkg.example");
    expect(p.create.slice(-4)).toEqual(["relay-worker:0.1.0", "relay", "work", "--lanes", "claude,codex"].slice(1));
    expect(p.create.filter((w) => w === "--mount" || w.startsWith("type=bind"))).toEqual([]);
    expect(p.create.join(" ")).not.toContain("/Users/");
  });
  it("installs relay from npm when the context has no tarball", () => {
    const p = containerPlan({ ...spec, relaySpec: "@kyleroche/relay@0.1.0" });
    expect(p.build).toContain("--build-arg");
    expect(p.build).toContain("RELAY_SPEC=@kyleroche/relay@0.1.0");
  });
  it("runs the join, the shell and doctor inside as the relay user; the service attaches", () => {
    const p = containerPlan({ ...spec, invite: "abc" });
    expect(p.join("https://relay.example.com")).toEqual(["/usr/local/bin/container", "exec", "--user", "relay", "-it", "relay-work", "relay", "setup", "--site", "https://relay.example.com", "--name", "relay-cli@mac-container", "--invite", "abc"]);
    expect(p.shell).toEqual(["/usr/local/bin/container", "exec", "--user", "relay", "-it", "relay-work", "bash"]);
    expect(p.doctor).toEqual(["/usr/local/bin/container", "exec", "--user", "relay", "relay-work", "relay", "doctor"]);
    expect(p.attach).toEqual(["/usr/local/bin/container", "start", "--attach", "relay-work"]);
    expect(p.logs(true, 20)).toEqual(["/usr/local/bin/container", "logs", "--follow", "-n", "20", "relay-work"]);
    expect(p.remove).toEqual(["/usr/local/bin/container", "delete", "relay-work"]);
  });
  it("reads the container's state from `container list --all --format json`", () => {
    const json = JSON.stringify([
      { configuration: { id: "buildkit", image: { reference: "ghcr.io/apple/container-builder-shim/builder:0.13.1" } }, status: { state: "running" } },
      { configuration: { id: "relay-work", image: { reference: "relay-worker:0.1.0" } }, status: { state: "stopped" } },
    ]);
    expect(containerStateFrom(json)).toEqual({ exists: true, running: false, state: "stopped", image: "relay-worker:0.1.0" });
    expect(containerStateFrom(JSON.stringify([{ configuration: { id: "relay-work" }, status: { state: "running" } }]))).toEqual({ exists: true, running: true, state: "running" });
    expect(containerStateFrom("[]")).toEqual({ exists: false, running: false });
    expect(containerStateFrom("not json")).toEqual({ exists: false, running: false });
  });
  it("reads the lanes line of `relay doctor` output", () => {
    expect(lanesFromDoctorOutput("ok    node          v24.1.0\nok    lanes         claude, codex (relay work would serve these); not: grok: no grok CLI or fx login\nok    sandbox       x")).toEqual(["claude", "codex"]);
    expect(lanesFromDoctorOutput("warn  lanes         none: gh is not logged in (run: gh auth login); no lane can push without it")).toEqual([]);
    expect(lanesFromDoctorOutput("ok    node          v24.1.0")).toBeUndefined();
  });
  it("asks the site about the token in the volume instead of looking for the file, and tells relay-entry which login ports to forward", () => {
    const p = containerPlan(spec);
    expect(p.siteCheck).toEqual(["/usr/local/bin/container", "exec", "--user", "relay", "relay-work", "relay", "whoami", "--json"]);
    // no plan word tests for credentials.json: a revoked grant leaves the file where it was
    expect(JSON.stringify(p)).not.toContain("credentials.json");
    expect(p.join("https://relay.example.com")).toEqual(["/usr/local/bin/container", "exec", "--user", "relay", "-it", "relay-work", "relay", "setup", "--site", "https://relay.example.com", "--name", "relay-cli@mac-container"]);
    expect(p.create.join(" ")).toContain("--env RELAY_LOGIN_PORTS=3000 1455");
  });
  it("reads the site's verdict from `relay whoami --json` output: the last JSON line with a known state, whatever else was printed", () => {
    const refused = { state: "refused", site: "https://relay.example.com", name: "oauth:relay-cli@mac-container", detail: "the refresh was refused (invalid_grant: The refresh token was revoked.)" };
    // a failed exec is read stderr first, then stdout
    expect(parseSiteTokenCheck(`[relay] something on stderr\n${JSON.stringify(refused)}`)).toEqual(refused);
    expect(parseSiteTokenCheck(`{"state":"accepted","site":"https://relay.example.com","name":"oauth:x","detail":"feed:read"}\n`)).toEqual({ state: "accepted", site: "https://relay.example.com", name: "oauth:x", detail: "feed:read" });
    expect(parseSiteTokenCheck(`{"state":"none","detail":"no site: relay on this machine uses its own database"}`)).toEqual({ state: "none", detail: "no site: relay on this machine uses its own database" });
    // no verdict: a relay inside from before the command, an exec that failed, a state nobody defined
    expect(parseSiteTokenCheck("error: unknown command 'whoami'")).toBeUndefined();
    expect(parseSiteTokenCheck("")).toBeUndefined();
    expect(parseSiteTokenCheck(`{"state":"maybe","detail":"x"}`)).toBeUndefined();
    expect(parseSiteTokenCheck("{ not json")).toBeUndefined();
  });
  it("gives each verdict its own exit code: refused is not unreachable, and no site at all is not a failure", () => {
    expect(siteCheckExitCode({ state: "accepted", site: "https://s", detail: "" })).toBe(0);
    expect(siteCheckExitCode({ state: "none", detail: "" })).toBe(0);
    expect(siteCheckExitCode({ state: "none", site: "https://s", detail: "" })).toBe(2);
    expect(siteCheckExitCode({ state: "refused", site: "https://s", detail: "" })).toBe(3);
    expect(siteCheckExitCode({ state: "unreachable", site: "https://s", detail: "" })).toBe(4);
  });
  it("spells the login commands: fx with its browser off and stdin open, claude and gh on a TTY, the redirect replay with curl inside", () => {
    const p = containerPlan(spec);
    expect(p.login.fx("grok")).toEqual(["/usr/local/bin/container", "exec", "--user", "relay", "-i", "relay-work", "env", "FX_NO_OPEN_BROWSER=1", "fx", "login", "grok"]);
    expect(p.login.fx("codex").slice(-2)).toEqual(["login", "codex"]);
    expect(p.login.claude).toEqual(["/usr/local/bin/container", "exec", "--user", "relay", "-it", "relay-work", "claude"]);
    expect(p.login.gh).toEqual(["/usr/local/bin/container", "exec", "--user", "relay", "-it", "relay-work", "gh", "auth", "login", "--git-protocol", "https", "--web"]);
    expect(p.login.ghSetupGit).toEqual(["/usr/local/bin/container", "exec", "--user", "relay", "relay-work", "gh", "auth", "setup-git"]);
    expect(p.login.replay("http://localhost:1455/auth/callback?code=c&state=s")).toEqual(["/usr/local/bin/container", "exec", "--user", "relay", "relay-work", "curl", "-fsS", "-o", "/dev/null", "http://localhost:1455/auth/callback?code=c&state=s"]);
  });

  const DOCTOR_INSIDE = [
    "ok    node          v24.11.0",
    "ok    cli:claude    /usr/local/bin/claude",
    "ok    login:claude  logged in (max)",
    "warn  cli:codex     not on PATH",
    "ok    cli:fx        /usr/local/bin/fx",
    "ok    login:fx      connected: codex",
    "warn  cli:grok      not on PATH",
    "ok    cli:gh        /usr/bin/gh",
    "fail  login:gh      not logged in; run: gh auth login",
    "warn  lanes         none: gh is not logged in (run: gh auth login); no lane can push without it",
    "ok    mode          site: https://relay.example.com (memory, feed, token, invite, task and webhook commands and the hooks use it)",
    "ok    auth          approved on /activate (device flow) as oauth:relay-cli@mac-container, expires 2026-11-16T22:10:02.000Z; renews itself with a refresh token",
    "fail  board         You're not logged in to Vercel. The board takes this machine's own Vercel login: run vercel login (Vercel CLI 66 or newer), then relay setup --board",
  ].join("\n");

  it("reads the logins from `relay doctor` output inside: fx covers codex and grok, an expired fx counts as missing", () => {
    expect(loginStatesFromDoctorOutput(DOCTOR_INSIDE)).toEqual({ claude: true, gh: false, vercel: false, codex: true, grok: false });
    expect(loginStatesFromDoctorOutput(DOCTOR_INSIDE.replace("ok    login:fx      connected: codex", "ok    login:fx      connected: codex, grok").replace("fail  login:gh      not logged in; run: gh auth login", "ok    login:gh      logged in").replace(/^fail  board .*$/m, "warn  board         General at api.vercel.com as kyleroche; relay's schemas are not registered there yet. Run: relay setup --board"))).toEqual({ claude: true, gh: true, vercel: true, codex: true, grok: true });
    expect(loginStatesFromDoctorOutput(DOCTOR_INSIDE.replace("ok    login:fx      connected: codex", "warn  login:fx      connected: codex; token expired and not refreshable, run: fx login"))).toEqual({ claude: true, gh: false, vercel: false, codex: false, grok: false });
    expect(loginStatesFromDoctorOutput(DOCTOR_INSIDE.replace("warn  cli:grok      not on PATH", "ok    cli:grok      /usr/local/bin/grok")).grok).toBe(true);
    expect(loginStatesFromDoctorOutput("")).toEqual({ claude: false, gh: false, vercel: false, codex: false, grok: false });
  });
  it("marks the login steps the volume already holds as kept; without doctor output every step is an instruction", () => {
    const unknown = containerLoginSteps();
    expect(unknown.allKept).toBe(false);
    expect(unknown.steps.map((s) => s.cmd)).toEqual(CONTAINER_LOGIN_STEPS.map((s) => s.cmd));
    expect(unknown.steps.every((s) => s.kept === undefined)).toBe(true);
    const some = containerLoginSteps(DOCTOR_INSIDE);
    expect(some.allKept).toBe(false);
    expect(some.steps.map((s) => [s.cmd, s.kept])).toEqual([
      ["relay work container shell", undefined],
      ["claude", true],
      ["gh auth login && gh auth setup-git", false],
      ["vercel login", false],
      ["fx login codex", true],
      ["FX_NO_OPEN_BROWSER=1 fx login grok", false],
      ["exit", undefined],
    ]);
    const all = containerLoginSteps(DOCTOR_INSIDE.replace("ok    login:fx      connected: codex", "ok    login:fx      connected: codex, grok").replace("fail  login:gh      not logged in; run: gh auth login", "ok    login:gh      logged in").replace(/^fail  board .*$/m, "ok    board         General at api.vercel.com as kyleroche; takes tasks from 1 owner; 1 worker (1 online)"));
    expect(all.allKept).toBe(true);
    expect(all.steps.filter((s) => s.kept).map((s) => s.login)).toEqual(["claude", "gh", "vercel", "codex", "grok"]);
  });
  it("reads the settings an update carries over from the container's row: the baked arguments, the passthrough env, the name, the size", () => {
    const row = {
      configuration: {
        id: "relay-work",
        image: { reference: "relay-worker:0.1.0" },
        initProcess: {
          arguments: ["relay", "work", "--lanes", "claude", "--jobs", "2"],
          environment: ["PATH=/usr/local/bin:/usr/bin", "RELAY_HOME=/home/relay/.harness", "RELAY_ISOLATION=container", "RELAY_WORKER_NAME=mac-container", "RELAY_WORKER_HOST=mac.local", "RELAY_LANE_ALLOWED_DOMAINS=pkg.example", "RELAY_LOGIN_PORTS=3000 1455", "NODE_VERSION=24.11.0"],
        },
        resources: { cpuOverhead: 1, cpus: 6, memoryInBytes: 8 * 2 ** 30 },
      },
      status: { state: "running" },
    };
    expect(containerSettingsFrom(JSON.stringify([row]))).toEqual({ args: ["--lanes", "claude", "--jobs", "2"], env: { RELAY_LANE_ALLOWED_DOMAINS: "pkg.example" }, workerName: "mac-container", host: "mac.local", memory: "8G", cpus: 6 });
    expect(containerSettingsFrom(JSON.stringify([{ configuration: { id: "relay-work", initProcess: { arguments: ["sleep", "infinity"] } } }]))).toEqual({ args: [], env: {} });
    expect(containerSettingsFrom("[]")).toBeUndefined();
    expect(containerSettingsFrom("nope")).toBeUndefined();
    expect(fmtMemory(4 * 2 ** 30)).toBe("4G");
    expect(fmtMemory(1536 * 2 ** 20)).toBe("1536M");
    expect(fmtMemory(2 ** 10)).toBe("1K");
    expect(fmtMemory(1000)).toBe("1000");
  });
  it("drops the options relay work no longer takes, each with its value, from a container made before", () => {
    expect(currentWorkArgs(["--lanes", "claude", "--max-interval", "900", "--labels", "gpu", "--jobs", "2", "--interval", "15", "--no-sandbox"])).toEqual(["--lanes", "claude", "--jobs", "2", "--no-sandbox"]);
    expect(currentWorkArgs([])).toEqual([]);
  });
  it("says whether the container runs this relay's image", () => {
    expect(imageStatus("relay-worker:0.2.0", "relay-worker:0.2.0")).toEqual({ current: true, line: "relay-worker:0.2.0 (this relay's build)" });
    const stale = imageStatus("relay-worker:0.1.0", "relay-worker:0.2.0");
    expect(stale.current).toBe(false);
    expect(stale.line).toContain("rebuild with relay work container update");
    expect(imageStatus(undefined, "relay-worker:0.2.0").current).toBe(false);
  });
});

describe("container login helpers (relay work container login)", () => {
  const GROK_URL = "https://auth.x.ai/oauth2/authorize?response_type=code&client_id=fx&redirect_uri=http%3A%2F%2F127.0.0.1%3A42723%2Fcallback&scope=openid&state=st4te&code_challenge=abc";
  const CODEX_URL = "https://auth.openai.com/oauth/authorize?response_type=code&client_id=app&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback&state=xyz";
  it("finds fx's authorize URL in its output and reads the loopback redirect it registered", () => {
    const grok = parseLoginUrl(`Open this URL in your browser to sign in:\n\n  ${GROK_URL}\n\nPaste the code shown by xAI and press enter: `);
    expect(grok).toEqual({ url: GROK_URL, redirectUri: "http://127.0.0.1:42723/callback", host: "127.0.0.1", port: 42723, path: "/callback", state: "st4te" });
    const codex = parseLoginUrl(`Sign in at ${CODEX_URL}.`);
    expect(codex).toMatchObject({ url: CODEX_URL, host: "localhost", port: 1455, path: "/auth/callback", state: "xyz" });
    // a URL without a redirect, a redirect to another host, or a cut chunk: not yet
    expect(parseLoginUrl("see https://docs.x.ai/login for help")).toBeUndefined();
    expect(parseLoginUrl("https://auth.example/authorize?redirect_uri=https%3A%2F%2Fexample.com%2Fcb")).toBeUndefined();
    expect(parseLoginUrl(GROK_URL.slice(0, 60))).toBeUndefined();
    expect(parseLoginUrl("")).toBeUndefined();
  });
  it("reads the code, state and errors from the browser's redirect, and replays it to the listener inside", () => {
    expect(parseLoginCallback("/callback?state=st4te&code=abc.def-123")).toEqual({ code: "abc.def-123", state: "st4te" });
    expect(parseLoginCallback("/auth/callback?error=access_denied&error_description=The+user+denied")).toEqual({ error: "access_denied", errorDescription: "The user denied" });
    expect(parseLoginCallback("/callback")).toEqual({});
    const codex = parseLoginUrl(CODEX_URL)!;
    expect(replayUrl(codex, "/auth/callback?code=c0de&state=xyz")).toBe("http://localhost:1455/auth/callback?code=c0de&state=xyz");
  });
  it("names the providers, their words and the by-hand steps", () => {
    expect(LOGIN_PROVIDERS).toEqual(["claude", "gh", "vercel", "codex", "grok"]);
    expect(OAUTH_PROVIDERS).toEqual(["codex", "grok"]);
    expect(isLoginProvider("grok")).toBe(true);
    expect(isLoginProvider("vercel")).toBe(true);
    expect(isLoginProvider("npm")).toBe(false);
    expect(fxLoginWords("grok")).toEqual(["env", "FX_NO_OPEN_BROWSER=1", "fx", "login", "grok"]);
    expect(manualLoginSteps("grok")[1]).toContain("paste only the code value");
    expect(manualLoginSteps("codex")[1]).toContain("fx login codex");
    expect(manualLoginSteps("gh")[1]).toContain("gh auth setup-git");
    expect(manualLoginSteps("claude")[1]).toContain("/login");
    expect(loginDonePage("grok", true)).toContain("grok: signed in");
    expect(loginDonePage("grok", false, "access_denied <x>")).toContain("access_denied &lt;x&gt;");
    expect(CONTAINER_LOGIN_COMMAND).toBe("relay work container login all");
  });
});
