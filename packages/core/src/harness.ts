import { loadConfig, ensureHome, type HarnessConfig } from "./config.ts";
import { openDb, type Db } from "./db/client.ts";
import { Ledger } from "./ledger/ledger.ts";
import type { Harness } from "./onboard/index.ts";
import { briefEmbedder } from "./brief/index.ts";
import { randomBytes } from "node:crypto";
import { readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import type { SiteTokenCheck } from "./client/check.ts";
import { credentialsFromToken, OAuthClientError, type OAuthTokenResponse, refreshAccessToken, TOKEN_REQUEST_TIMEOUT_MS, tokenIsStale } from "./client/device.ts";
import { type HttpFetch, httpClient, RelayHttpError, SiteModeError } from "./client/http.ts";
import { localClient } from "./client/local.ts";
import { credentialsPath, readSiteConfig, writeSiteConfig } from "./client/site.ts";
import type { ClientMode, RelayClient } from "./client/types.ts";

export interface OpenHarness extends Harness {
  cfg: HarnessConfig;
  /** The database. In site mode without `local: true` this handle throws SiteModeError on use. */
  db: Db;
  ledger: Ledger;
  /** The command surface: local (over `db`) or site (over the hosted API). */
  client: RelayClient;
  mode: ClientMode;
  close(): Promise<void>;
}

export interface OpenHarnessOptions {
  /** Open the local database even when a site is configured (`relay link` digests locally, then uploads). */
  local?: boolean;
  /** Attribution for writes made through the client (default `human:<user>`). */
  actor?: string;
}

/** A Db that refuses every call: what `h.db` is in site mode, so a command that still needs SQL fails with one clear line. */
export function siteModeDb(site: string): Db {
  const refuse = (): never => {
    throw new SiteModeError("direct database access", `this CLI talks to ${site}; run the command on the machine that holds the database or remove the site with \`relay setup --no-site\``);
  };
  return { driver: "pglite", query: async () => refuse(), exec: async () => refuse(), transaction: async () => refuse(), close: async () => {} };
}

export const defaultActor = (): string => `human:${process.env.RELAY_ACTOR ?? process.env.USER ?? "local"}`;

/**
 * Open the harness. With a site configured (`relay setup --site`), `client` talks to it over HTTPS and no database is
 * opened unless `local` is set; otherwise `client` wraps the database (Postgres via DATABASE_URL, else embedded PGlite).
 */
/**
 * A site token from the device flow or an invite lives 24 hours; its refresh token lives 90 days. When the access
 * token is about to lapse, trade the refresh token for a new pair and store it, so hooks and commands never see a 401.
 * A refresh the site refused (revoked, expired, reused) says to approve the machine again; one the site could not
 * answer (a network error, a 5xx) says so and leaves the stored credential alone, since the next try may succeed.
 */
export async function refreshSiteTokenIfStale(cfg: HarnessConfig, now: number = Date.now()): Promise<HarnessConfig> {
  if (!cfg.site || !cfg.siteToken || !cfg.siteRefreshToken || !tokenIsStale(cfg.siteTokenExpiresAt, now)) return cfg;
  if (cfg.siteTokenSource === "env") return cfg;
  return refreshSiteToken(cfg, now);
}

/** True when the credential can be renewed from here: a refresh token from the device flow or an invite, not RELAY_TOKEN. */
export const canRefreshSiteToken = (cfg: HarnessConfig): boolean => !!cfg.site && !!cfg.siteRefreshToken && cfg.siteTokenSource !== "env";

/**
 * Serialise refreshes across the processes that share one credential file (CLI commands, hooks, the stdio MCP bridge,
 * a worker): a refresh rotates the refresh token, and the server treats an old one that comes back as a leaked chain
 * and revokes every token on it. The lock is a file next to credentials.json created exclusively, holding an id only
 * its owner knows. A holder is done within the token request's timeout, so a lock older than `STALE_LOCK_MS` belongs
 * to a process that died, and a waiter removes it and queues again. A waiter waits longer than that, so it does not
 * refresh beside a live holder; past `LOCK_WAIT_MS`, or where no lock file can be made, it goes ahead unguarded,
 * and what then protects the grant is the one more time the server honours the token a rotation just replaced.
 */
const STALE_LOCK_MS = TOKEN_REQUEST_TIMEOUT_MS + 5_000;
const LOCK_WAIT_MS = STALE_LOCK_MS + 5_000;
async function withCredentialLock<T>(home: string | undefined, fn: () => Promise<T>): Promise<T> {
  const lock = `${credentialsPath(home)}.lock`;
  const mine = `${process.pid} ${randomBytes(8).toString("hex")}`;
  const started = Date.now();
  let held = false;
  while (!held) {
    try {
      writeFileSync(lock, `${mine} ${new Date().toISOString()}\n`, { flag: "wx" });
      held = true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") break; // no lock possible here (read-only home): refresh unguarded
      try {
        const dead = readFileSync(lock, "utf8");
        if (Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS) {
          // remove it only if it is still the lock judged dead: another waiter may have replaced it a moment ago
          if (readFileSync(lock, "utf8") === dead) unlinkSync(lock);
          continue;
        }
      } catch {
        continue; // vanished between the calls: try again
      }
      if (Date.now() - started > LOCK_WAIT_MS) break;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  try {
    return await fn();
  } finally {
    if (held) {
      try {
        // only its own: a holder that stalled past the stale threshold was replaced, and the file is someone else's now
        if (readFileSync(lock, "utf8").startsWith(mine)) unlinkSync(lock);
      } catch {
        // already gone
      }
    }
  }
}

/** The config with whatever credential the file holds now, when another process stored a newer one than `cfg` carries. */
function adoptStored(cfg: HarnessConfig, now: number): HarnessConfig | undefined {
  const stored = readSiteConfig(cfg.home);
  if (!stored.token || stored.tokenSource === "env" || stored.site !== cfg.site) return undefined;
  if (stored.token === cfg.siteToken || tokenIsStale(stored.tokenExpiresAt, now)) return undefined;
  const next: HarnessConfig = { ...cfg, siteToken: stored.token };
  if (stored.refreshToken) next.siteRefreshToken = stored.refreshToken;
  if (stored.tokenExpiresAt) next.siteTokenExpiresAt = stored.tokenExpiresAt;
  if (stored.tokenName) next.siteTokenName = stored.tokenName;
  return next;
}

/**
 * A renewal that failed, with the verdict as data for `checkSiteToken`: `refused` when the site answered and turned
 * the refresh down (only a new approval joins the machine again), false when the site gave no answer.
 */
export class SiteTokenRenewalError extends Error {
  constructor(
    message: string,
    readonly refused: boolean,
    /** What the site said (`invalid_grant: The refresh token was revoked.`), or why there was no answer. */
    readonly why: string,
  ) {
    super(message);
    this.name = "SiteTokenRenewalError";
  }
}

/**
 * Trade the refresh token for a new pair now, whatever the expiry says (the site answered 401 to a token that
 * looked valid: revoked, or rotated by another process). Stores the new credential and returns the config with it.
 * Under the credential lock, and only after re-reading the file: when another process renewed the credential first,
 * its pair is adopted and nothing is sent, so two refreshers never spend the same refresh token.
 */
export async function refreshSiteToken(cfg: HarnessConfig, now: number = Date.now(), deps: { fetch?: HttpFetch } = {}): Promise<HarnessConfig> {
  if (!cfg.site || !cfg.siteRefreshToken) throw new Error(`the site token cannot be renewed: no refresh token is stored; run \`relay setup --site ${cfg.site ?? "<url>"}\` to approve this machine again`);
  const site = cfg.site;
  return withCredentialLock(cfg.home, async () => {
    const fresh = adoptStored(cfg, now);
    if (fresh) return fresh;
    // the file may hold a rotated refresh token from a renewal that was then revoked server-side; prefer the stored one
    const stored = readSiteConfig(cfg.home);
    const refreshToken = stored.site === site && stored.refreshToken && stored.tokenSource !== "env" ? stored.refreshToken : cfg.siteRefreshToken!;
    let r: OAuthTokenResponse;
    try {
      r = await refreshAccessToken({ site, refreshToken, ...(deps.fetch ? { fetch: deps.fetch } : {}) });
    } catch (e) {
      const late = adoptStored(cfg, now); // a renewal that landed while we were refused
      if (late) return late;
      const why = e instanceof OAuthClientError ? `${e.code}: ${e.description}` : e instanceof Error ? e.message : String(e);
      // A site that is down or failed on its side has not touched the grant: saying "approve again" there would have
      // the person throw a working grant away. Any answer the site did give as a refusal means a new approval.
      const unanswered = !(e instanceof OAuthClientError) || e.status >= 500 || e.status === 429;
      if (unanswered) throw new SiteTokenRenewalError(`the site token could not be renewed just now (${why}); the stored credential is unchanged and the next command tries again`, false, why);
      throw new SiteTokenRenewalError(`${site} refused to renew this machine's token (${why}); run \`relay setup --site ${site}\` to approve this machine again`, true, why);
    }
    const c = credentialsFromToken(r, now);
    writeSiteConfig({ site, token: { token: c.token, refreshToken: c.refreshToken, expiresAt: c.expiresAt, source: cfg.siteTokenSource ?? "device", tokenName: r.token_name ?? cfg.siteTokenName ?? null } }, cfg.home);
    const next: HarnessConfig = { ...cfg, siteToken: c.token };
    if (c.refreshToken) next.siteRefreshToken = c.refreshToken;
    if (c.expiresAt) next.siteTokenExpiresAt = c.expiresAt;
    if (r.token_name) next.siteTokenName = r.token_name;
    return next;
  });
}

/**
 * Ask the site whether it accepts this machine's token: the one place "is this machine joined" is decided, since a
 * credentials file that holds a revoked grant looks the same on disk as one that works. A token that is due is
 * renewed first, and a token the site answers 401 to is renewed once and asked about again (another process may have
 * rotated it), exactly as a command would. `refused` is only ever the site's own answer: to the token (401, 403) or
 * to its refresh (`refreshSiteToken`'s own verdict). No answer, a timeout or a server error is `unreachable`.
 */
export async function checkSiteToken(cfg: HarnessConfig = loadConfig(), deps: { fetch?: HttpFetch; now?: number } = {}): Promise<SiteTokenCheck> {
  if (!cfg.site) return { state: "none", detail: "no site: relay on this machine uses its own database" };
  const site = cfg.site;
  if (!cfg.siteToken) return { state: "none", site, detail: `${site} is configured without a token` };
  const now = deps.now ?? Date.now();
  // the question waits as long as a token request does, then the site counts as not answering
  const ask: HttpFetch = deps.fetch ?? ((u, i) => fetch(u, { ...i, signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS) }));
  const named = cfg.siteTokenName ? { name: cfg.siteTokenName } : {};
  const words = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 200);
  let renewed = false;
  /** Renew the pair; the check to return when that failed. */
  const renew = async (): Promise<SiteTokenCheck | undefined> => {
    renewed = true;
    try {
      cfg = await refreshSiteToken(cfg, now, deps.fetch ? { fetch: deps.fetch } : {});
      return undefined;
    } catch (e) {
      if (e instanceof SiteTokenRenewalError) return { state: e.refused ? "refused" : "unreachable", site, ...named, detail: e.refused ? `the refresh was refused (${e.why})` : `the refresh got no answer (${e.why})` };
      return { state: "unreachable", site, ...named, detail: words(e) };
    }
  };
  if (canRefreshSiteToken(cfg) && tokenIsStale(cfg.siteTokenExpiresAt, now)) {
    const failed = await renew();
    if (failed) return failed;
  }
  for (;;) {
    try {
      const who = await httpClient({ site, token: cfg.siteToken!, fetch: ask }).whoami();
      return { state: "accepted", site, name: who.name, detail: `${who.scopes.join(", ") || "no scopes"}${who.expires_at ? `; expires ${who.expires_at}` : ""}` };
    } catch (e) {
      if (!(e instanceof RelayHttpError)) return { state: "unreachable", site, ...named, detail: words(e) };
      if (e.status !== 401 && e.status !== 403) return { state: "unreachable", site, ...named, detail: `the site answered HTTP ${e.status}` };
      if (renewed || !canRefreshSiteToken(cfg)) return { state: "refused", site, ...named, detail: `the site answered ${e.status} to the token` };
      const failed = await renew();
      if (failed) return failed;
    }
  }
}

export async function openHarness(cfg: HarnessConfig = loadConfig(), opts: OpenHarnessOptions = {}): Promise<OpenHarness> {
  ensureHome(cfg);
  const actor = opts.actor ?? defaultActor();
  cfg = await refreshSiteTokenIfStale(cfg);
  const siteMode = !!cfg.site && !!cfg.siteToken;
  const db = siteMode && !opts.local ? siteModeDb(cfg.site!) : await openDb(cfg.databaseUrl ? { url: cfg.databaseUrl } : { file: cfg.dbFile });
  const ledger = new Ledger(db);
  const client: RelayClient = siteMode ? httpClient({ site: cfg.site!, token: cfg.siteToken!, actor }) : localClient(db, { actor, embed: briefEmbedder({ cfg, ledger }), ...(cfg.site ? { installUrl: `${cfg.site}/setup/github` } : {}) });
  return {
    cfg,
    db,
    ledger,
    client,
    mode: siteMode ? "site" : "local",
    async close() {
      await client.close();
      await db.close();
    },
  };
}
