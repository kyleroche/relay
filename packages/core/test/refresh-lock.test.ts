import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { defaultConfig, type HarnessConfig } from "../src/config.ts";
import type { HttpFetch } from "../src/client/http.ts";
import { readSiteConfig, writeSiteConfig } from "../src/client/site.ts";
import { checkSiteToken, refreshSiteToken, refreshSiteTokenIfStale } from "../src/harness.ts";

/**
 * Two processes share one credentials.json (a CLI command and the MCP bridge, a worker and a hook). A refresh rotates
 * the refresh token and the server revokes the whole chain when the old one is used again, so refreshes must be
 * serialised and a refresher must adopt a pair another process stored instead of spending its own stale one.
 */

const SITE = "https://relay.test";
const NOW = Date.UTC(2026, 9, 26, 12, 0, 0);
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A token endpoint with rotation and reuse detection, counting the refreshes it served. */
function fakeServer(initialRefresh: string) {
  let current = initialRefresh;
  let n = 0;
  const revoked = new Set<string>();
  const fetchImpl: HttpFetch = async (url, init) => {
    expect(url).toBe(`${SITE}/oauth/token`);
    const form = new URLSearchParams(init.body as string);
    expect(form.get("grant_type")).toBe("refresh_token");
    const rt = form.get("refresh_token") ?? "";
    const json = (status: number, body: unknown) => ({ ok: status < 400, status, headers: { get: () => "application/json" }, text: async () => JSON.stringify(body) });
    if (rt !== current || revoked.has(rt)) {
      revoked.add(current); // the chain leaked: everything after it dies
      return json(400, { error: "invalid_grant", error_description: "The refresh token was revoked." });
    }
    n += 1;
    current = `rrt_${n}`;
    return json(200, { access_token: `rly_${n}`, token_type: "bearer", expires_in: 86_400, refresh_token: current, scope: "feed:read", token_name: "oauth:relay-cli@test" });
  };
  return { fetchImpl, refreshes: () => n, current: () => current };
}

function home(): string {
  const d = mkdtempSync(join(tmpdir(), "relay-refresh-"));
  dirs.push(d);
  return d;
}

function staleCfg(h: string): HarnessConfig {
  const expiresAt = new Date(NOW - 60_000).toISOString(); // already lapsed
  writeSiteConfig({ site: SITE, token: { token: "rly_0", refreshToken: "rrt_0", expiresAt, source: "device", tokenName: "oauth:relay-cli@test" } }, h);
  return { ...defaultConfig(), home: h, site: SITE, siteToken: "rly_0", siteRefreshToken: "rrt_0", siteTokenExpiresAt: expiresAt, siteTokenSource: "device", siteTokenName: "oauth:relay-cli@test" };
}

describe("site token refresh across processes", () => {
  it("two refreshers with the same stale credential make one request and end with the same pair", async () => {
    const h = home();
    const cfg = staleCfg(h);
    const server = fakeServer("rrt_0");
    const [a, b] = await Promise.all([refreshSiteToken(cfg, NOW, { fetch: server.fetchImpl }), refreshSiteToken(cfg, NOW, { fetch: server.fetchImpl })]);
    expect(server.refreshes()).toBe(1);
    expect(a.siteToken).toBe("rly_1");
    expect(b.siteToken).toBe("rly_1");
    expect(a.siteRefreshToken).toBe("rrt_1");
    expect(readSiteConfig(h).token).toBe("rly_1");
    expect(server.current()).toBe("rrt_1"); // the chain is intact
  });

  it("adopts a pair another process stored instead of spending a stale refresh token", async () => {
    const h = home();
    const cfg = staleCfg(h);
    const server = fakeServer("rrt_0");
    // "another process" renewed and wrote the file while this one still holds rly_0 in memory
    writeSiteConfig({ site: SITE, token: { token: "rly_9", refreshToken: "rrt_9", expiresAt: new Date(NOW + 80_000_000).toISOString(), source: "device", tokenName: "oauth:relay-cli@test" } }, h);
    const next = await refreshSiteTokenIfStale(cfg, NOW);
    expect(next.siteToken).toBe("rly_9");
    expect(next.siteRefreshToken).toBe("rrt_9");
    expect(server.refreshes()).toBe(0);
  });

  it("a refused refresh still fails with the setup hint when nobody else renewed", async () => {
    const h = home();
    const cfg = staleCfg(h);
    const server = fakeServer("rrt_other");
    await expect(refreshSiteToken(cfg, NOW, { fetch: server.fetchImpl })).rejects.toThrow(/invalid_grant.*relay setup --site/);
  });

  it("a dead lock from a crashed process is taken over", async () => {
    const h = home();
    const cfg = staleCfg(h);
    const lock = join(h, "credentials.json.lock");
    writeFileSync(lock, "99999 long ago\n");
    const old = new Date(Date.now() - 120_000);
    utimesSync(lock, old, old);
    const server = fakeServer("rrt_0");
    const next = await refreshSiteToken(cfg, NOW, { fetch: server.fetchImpl });
    expect(next.siteToken).toBe("rly_1");
  });

  it("a live lock is waited for and left to its holder", async () => {
    const h = home();
    const cfg = staleCfg(h);
    const lock = join(h, "credentials.json.lock");
    writeFileSync(lock, "99999 someone-else now\n");
    const server = fakeServer("rrt_0");
    // the holder finishes while this refresher waits: it stored a new pair and released its lock
    setTimeout(() => {
      writeSiteConfig({ site: SITE, token: { token: "rly_7", refreshToken: "rrt_7", expiresAt: new Date(NOW + 80_000_000).toISOString(), source: "device", tokenName: "oauth:relay-cli@test" } }, h);
      rmSync(lock);
    }, 300);
    const next = await refreshSiteToken(cfg, NOW, { fetch: server.fetchImpl });
    expect(next.siteToken).toBe("rly_7");
    expect(server.refreshes()).toBe(0);
  });

  it("a holder whose lock was replaced while it worked leaves the new holder's lock alone", async () => {
    const h = home();
    const cfg = staleCfg(h);
    const lock = join(h, "credentials.json.lock");
    const server = fakeServer("rrt_0");
    // while the request is out, the lock becomes someone else's (this holder stalled past the stale threshold)
    const slow: HttpFetch = async (url, init) => {
      writeFileSync(lock, "4242 another-holder now\n");
      return server.fetchImpl(url, init);
    };
    await refreshSiteToken(cfg, NOW, { fetch: slow });
    expect(readFileSync(lock, "utf8")).toBe("4242 another-holder now\n");
  });

  it("the token request carries a timeout, so a hung site cannot hold the lock for ever", async () => {
    const h = home();
    const cfg = staleCfg(h);
    const server = fakeServer("rrt_0");
    let signal: AbortSignal | undefined;
    await refreshSiteToken(cfg, NOW, {
      fetch: async (url, init) => {
        signal = init.signal;
        return server.fetchImpl(url, init);
      },
    });
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  it("a site that fails or cannot be reached is not a reason to approve the machine again", async () => {
    const h = home();
    const cfg = staleCfg(h);
    const answering = (status: number, body: unknown): HttpFetch => async () => ({ ok: false, status, headers: { get: () => "application/json" }, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) });
    const message = async (f: HttpFetch) => ((await refreshSiteToken(cfg, NOW, { fetch: f }).catch((x: unknown) => x)) as Error).message;
    const again = /relay setup --site/;
    const later = /could not be renewed just now.*unchanged/;
    expect(await message(answering(500, { error: "server_error", error_description: "Unexpected error." }))).toMatch(later);
    expect(await message(answering(502, "<html>Bad Gateway</html>"))).toMatch(later);
    expect(await message(answering(429, { error: "slow_down", error_description: "Rate limit exceeded." }))).toMatch(later);
    const down = await message(async () => {
      throw new Error("fetch failed");
    });
    expect(down).toMatch(later);
    expect(down).not.toMatch(again);
    expect(readSiteConfig(h).refreshToken).toBe("rrt_0"); // nothing was thrown away
    // an answer that refuses is: the grant is gone, or this is not a relay site at all
    expect(await message(fakeServer("rrt_other").fetchImpl)).toMatch(again);
    expect(await message(answering(404, "Not Found"))).toMatch(again);
  });

  it("a renewal replaces credentials.json in one step, keeps it private and leaves config.json alone", async () => {
    const h = home();
    const cfg = staleCfg(h);
    const config = join(h, "config.json");
    writeFileSync(config, JSON.stringify({ site: SITE, board: { team: "team_x" } }, null, 2) + "\n");
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(config, old, old);
    const before = statSync(join(h, "credentials.json")).ino;
    await refreshSiteToken(cfg, NOW, { fetch: fakeServer("rrt_0").fetchImpl });
    expect(statSync(join(h, "credentials.json")).ino).not.toBe(before); // a new file moved into place, never the old one half rewritten
    expect(readdirSync(h).filter((f) => f.includes(".tmp"))).toEqual([]);
    expect(statSync(config).mtimeMs).toBe(old.getTime());
    expect(JSON.parse(readFileSync(config, "utf8")).board.team).toBe("team_x");
    expect(statSync(join(h, "credentials.json")).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(join(h, "credentials.json"), "utf8")).refresh_token).toBe("rrt_1");
  });

  it("separate processes that renew at the same moment spend the refresh token once", async () => {
    // A token endpoint over HTTP with rotation and strict reuse detection: one replay ends the grant.
    let current = "rrt_0";
    let n = 0;
    let replays = 0;
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (d: Buffer) => (body += d.toString()));
      req.on("end", () => {
        const rt = new URLSearchParams(body).get("refresh_token");
        const answer = (status: number, json: unknown) => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(json));
        };
        if (rt !== current) {
          replays += 1;
          current = "revoked";
          return answer(400, { error: "invalid_grant", error_description: "The refresh token was already used; the grant has been revoked. Authorize again." });
        }
        n += 1;
        current = `rrt_${n}`;
        const pair = { access_token: `rly_${n}`, token_type: "bearer", expires_in: 86_400, refresh_token: current, scope: "feed:read", token_name: "oauth:relay-cli@test" };
        setTimeout(() => answer(200, pair), 200); // long enough for every other process to arrive meanwhile
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const site = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const h = home();
      writeSiteConfig({ site, token: { token: "rly_0", refreshToken: "rrt_0", expiresAt: new Date(Date.now() - 60_000).toISOString(), source: "device", tokenName: "oauth:relay-cli@test" } }, h);
      const child = fileURLToPath(new URL("./helpers/refresh-child.ts", import.meta.url));
      const env: Record<string, string | undefined> = { ...process.env, RELAY_HOME: h };
      delete env.RELAY_SITE;
      delete env.RELAY_TOKEN;
      // each child says "ready" once it is loaded and renews when its stdin closes, so they start together however long they took to boot
      const children = Array.from({ length: 5 }, () => {
        const p = spawn(process.execPath, ["--import", "tsx", child], { env, cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: ["pipe", "pipe", "pipe"] });
        let out = "";
        let err = "";
        let ready!: () => void;
        const loaded = new Promise<void>((r) => (ready = r));
        p.stdout.on("data", (d: Buffer) => {
          out += d.toString();
          if (out.includes("ready\n")) ready();
        });
        p.stderr.on("data", (d: Buffer) => (err += d.toString()));
        const done = new Promise<{ ok: boolean; token?: string; error?: string }>((resolve, reject) => {
          p.on("error", reject);
          p.on("close", () => {
            try {
              resolve(JSON.parse(out.slice(out.indexOf("ready\n") + 6)) as { ok: boolean; token?: string; error?: string });
            } catch {
              reject(new Error(`the child printed no result: ${err.slice(0, 400)}`));
            }
          });
        });
        return { p, loaded, done };
      });
      await Promise.race([Promise.all(children.map((c) => c.loaded)), Promise.all(children.map((c) => c.done))]);
      for (const c of children) c.p.stdin.end();
      const results = await Promise.all(children.map((c) => c.done));
      expect(results).toEqual(Array.from({ length: 5 }, () => ({ ok: true, token: "rly_1" })));
      expect(n).toBe(1);
      expect(replays).toBe(0);
      expect(readSiteConfig(h).refreshToken).toBe("rrt_1");
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});

/**
 * "Is this machine joined" is the site's answer, never the credentials file's: the file is there all the same when
 * its grant was revoked (the container tier kept such a token and said "joined"). A refusal and a site that did not
 * answer are different verdicts, since only a refusal is a reason to ask a person for a new approval.
 */
describe("checkSiteToken", () => {
  const json = (status: number, body: unknown) => ({ ok: status < 400, status, headers: { get: () => "application/json" }, text: async () => JSON.stringify(body) });
  /** A site: the token endpoint of `server` (or none) and /api/v1/whoami accepting exactly `good`. */
  function site(opts: { good?: string; token?: HttpFetch; whoami?: () => ReturnType<typeof json> }) {
    const calls: string[] = [];
    const fetchImpl: HttpFetch = async (url, init) => {
      calls.push(url.replace(SITE, ""));
      if (url === `${SITE}/oauth/token`) return opts.token ? opts.token(url, init) : json(400, { error: "invalid_grant", error_description: "The refresh token was revoked." });
      if (opts.whoami) return opts.whoami();
      return init.headers.authorization === `Bearer ${opts.good}`
        ? json(200, { actor: "oauth:relay-cli@test", name: "oauth:relay-cli@test", scopes: ["feed:read", "memory:read"], expires_at: "2026-10-27T12:00:00.000Z", source: "db" })
        : json(401, { title: "Unauthorized", detail: "Send a bearer token or sign in." });
    };
    return { fetchImpl, calls };
  }
  function freshCfg(h: string): HarnessConfig {
    const expiresAt = new Date(NOW + 3_600_000).toISOString();
    writeSiteConfig({ site: SITE, token: { token: "rly_0", refreshToken: "rrt_0", expiresAt, source: "device", tokenName: "oauth:relay-cli@test" } }, h);
    return { ...defaultConfig(), home: h, site: SITE, siteToken: "rly_0", siteRefreshToken: "rrt_0", siteTokenExpiresAt: expiresAt, siteTokenSource: "device", siteTokenName: "oauth:relay-cli@test" };
  }

  it("accepted: the site takes the token and names it", async () => {
    const s = site({ good: "rly_0" });
    expect(await checkSiteToken(freshCfg(home()), { fetch: s.fetchImpl, now: NOW })).toEqual({ state: "accepted", site: SITE, name: "oauth:relay-cli@test", detail: "feed:read, memory:read; expires 2026-10-27T12:00:00.000Z" });
    expect(s.calls).toEqual(["/api/v1/whoami"]);
  });

  it("accepted after a renewal: a token that is due is refreshed first, as a command would", async () => {
    const h = home();
    const server = fakeServer("rrt_0");
    const s = site({ good: "rly_1", token: server.fetchImpl });
    const c = await checkSiteToken(staleCfg(h), { fetch: s.fetchImpl, now: NOW });
    expect(c.state).toBe("accepted");
    expect(s.calls).toEqual(["/oauth/token", "/api/v1/whoami"]);
    expect(readSiteConfig(h).token).toBe("rly_1");
  });

  it("refused: the file holds a token whose refresh the site revoked (what the container kept as joined)", async () => {
    const h = home();
    const s = site({ good: "rly_never" });
    const c = await checkSiteToken(staleCfg(h), { fetch: s.fetchImpl, now: NOW });
    expect(c).toEqual({ state: "refused", site: SITE, name: "oauth:relay-cli@test", detail: "the refresh was refused (invalid_grant: The refresh token was revoked.)" });
    // the file is still there, which is all the old check looked at
    expect(readSiteConfig(h).token).toBe("rly_0");
  });

  it("refused: a token that looks valid gets a 401, one renewal is tried, and the site turns that down too", async () => {
    const s = site({ good: "rly_never" });
    const c = await checkSiteToken(freshCfg(home()), { fetch: s.fetchImpl, now: NOW });
    expect(c.state).toBe("refused");
    expect(s.calls).toEqual(["/api/v1/whoami", "/oauth/token"]);
  });

  it("accepted: a 401 to a token another process rotated is answered by one renewal and a second ask", async () => {
    const server = fakeServer("rrt_0");
    const s = site({ good: "rly_1", token: server.fetchImpl });
    const c = await checkSiteToken(freshCfg(home()), { fetch: s.fetchImpl, now: NOW });
    expect(c.state).toBe("accepted");
    expect(s.calls).toEqual(["/api/v1/whoami", "/oauth/token", "/api/v1/whoami"]);
  });

  it("refused: a pasted token with no refresh that the site answers 401 to", async () => {
    const h = home();
    writeSiteConfig({ site: SITE, token: { token: "rly_pasted", source: "manual" } }, h);
    const s = site({ good: "rly_other" });
    const c = await checkSiteToken({ ...defaultConfig(), home: h, site: SITE, siteToken: "rly_pasted", siteTokenSource: "manual" }, { fetch: s.fetchImpl, now: NOW });
    expect(c).toEqual({ state: "refused", site: SITE, detail: "the site answered 401 to the token" });
    expect(s.calls).toEqual(["/api/v1/whoami"]);
  });

  it("unreachable, not refused: no network, a server error, or a refresh the site could not serve", async () => {
    const down: HttpFetch = async () => {
      throw new Error("fetch failed");
    };
    expect(await checkSiteToken(freshCfg(home()), { fetch: down, now: NOW })).toEqual({ state: "unreachable", site: SITE, name: "oauth:relay-cli@test", detail: "fetch failed" });
    expect(await checkSiteToken(staleCfg(home()), { fetch: down, now: NOW })).toMatchObject({ state: "unreachable", detail: "the refresh got no answer (fetch failed)" });
    const s = site({ whoami: () => json(503, { title: "Service Unavailable" }) });
    expect(await checkSiteToken(freshCfg(home()), { fetch: s.fetchImpl, now: NOW })).toMatchObject({ state: "unreachable", detail: "the site answered HTTP 503" });
    const t = site({ token: async () => json(502, { error: "server_error" }) });
    expect(await checkSiteToken(staleCfg(home()), { fetch: t.fetchImpl, now: NOW })).toMatchObject({ state: "unreachable", detail: "the refresh got no answer (server_error: )" });
    // a rate limit is no verdict on the grant either
    const r = site({ token: async () => json(429, { error: "slow_down", error_description: "Too many requests." }) });
    expect(await checkSiteToken(staleCfg(home()), { fetch: r.fetchImpl, now: NOW })).toMatchObject({ state: "unreachable", detail: "the refresh got no answer (slow_down: Too many requests.)" });
  });

  it("none: no site, or a site without a token; nothing is asked", async () => {
    const s = site({ good: "x" });
    expect(await checkSiteToken({ ...defaultConfig(), home: home() }, { fetch: s.fetchImpl, now: NOW })).toEqual({ state: "none", detail: "no site: relay on this machine uses its own database" });
    expect(await checkSiteToken({ ...defaultConfig(), home: home(), site: SITE }, { fetch: s.fetchImpl, now: NOW })).toEqual({ state: "none", site: SITE, detail: `${SITE} is configured without a token` });
    expect(s.calls).toEqual([]);
  });
});
