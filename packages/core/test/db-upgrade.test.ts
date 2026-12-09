/**
 * The embedded database across a PostgreSQL major: the refusal before the engine opens an older directory, and
 * `upgradeDataDir`, which `relay db upgrade` runs. The older directories are real ones, written by PGlite 0.5.17,
 * which the suite gets the way the command does: `npm pack`, checked against the pinned sha512. The two tarballs are
 * kept under the system's temporary directory, so only a machine's first run needs the npm registry. Without them
 * the cases that need the old engine are skipped with the reason printed; in CI that is a failure instead.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULT_PGLITE_FILE, DbVersionError, PG_MAJOR, backupDir, dataDirVersion, interruptedUpgrade, openDb, pgliteDb, stagingDir, upgradeCommand, type Db, type PGliteLike } from "../src/db/client.ts";
import { currentVersion, loadMigrations, migrate } from "../src/db/migrate.ts";
import * as events from "../src/db/events.ts";
import * as memory from "../src/db/memory.ts";
import * as projects from "../src/db/projects.ts";
import { DbUpgradeError, OLD_ENGINES, dirHolders, fetchOldEngine, npmPack, upgradeDataDir, type FetchedEngine, type Pack } from "../src/db/upgrade.ts";

const TARBALLS = join(tmpdir(), "relay-test-tarballs");
const LATEST = Math.max(...loadMigrations().map((m) => m.version));
const scratch = mkdtempSync(join(tmpdir(), "relay-upgrade-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

let n = 0;
const fresh = (): string => join(scratch, `case-${++n}`, "relay.pglite");

/** A directory that only says which PostgreSQL wrote it: enough for everything that must not open it. */
function stub(major: number): string {
  const dir = fresh();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "PG_VERSION"), `${major}\n`);
  return dir;
}

const kept = (spec: string): string => join(TARBALLS, `${spec.replace(/[^a-z0-9.@-]+/gi, "_")}.tgz`);

/** `npm pack` the first time, the kept tarball after that. `fetchOldEngine` hashes what it is handed either way. */
const pack: Pack = async (spec, dest) => {
  const file = join(dest, "package.tgz");
  if (existsSync(kept(spec))) {
    copyFileSync(kept(spec), file);
    return file;
  }
  const got = await npmPack(spec, dest);
  mkdirSync(TARBALLS, { recursive: true });
  copyFileSync(got, kept(spec));
  return got;
};

const neverPack: Pack = async () => {
  throw new Error("the old engine must not be fetched here");
};

/** Why the old engine cannot be had on this machine, or undefined when it can. */
const noEngine: string | undefined = await (async () => {
  const probe = mkdtempSync(join(scratch, "probe-"));
  try {
    await fetchOldEngine(OLD_ENGINES[18]!, probe, { pack });
    return undefined;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();
if (noEngine && process.env.CI) throw new Error(`the upgrade tests need PGlite 0.5.17 from the npm registry: ${noEngine}`);
if (noEngine) console.warn(`SKIPPED: the tests that upgrade a PostgreSQL 18 directory did not run (${noEngine})`);

describe("a data directory from another PostgreSQL major", () => {
  it("reads the major from PG_VERSION, and nothing from a directory that is not there", () => {
    expect(dataDirVersion(stub(18))).toBe(18);
    expect(dataDirVersion(join(scratch, "absent"))).toBeUndefined();
  });

  it("PG_MAJOR is what the pinned engine writes", async () => {
    const dir = fresh();
    const db = await openDb({ file: dir });
    await db.close();
    expect(dataDirVersion(dir)).toBe(PG_MAJOR);
  });

  it("is refused before the engine opens it, with the one command to run", async () => {
    const dir = stub(18);
    const before = readdirSync(dir);
    const err = await openDb({ file: dir }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DbVersionError);
    const e = err as DbVersionError;
    expect(e.upgradable).toBe(true);
    expect(e.message).toBe(`the database at ${dir} was written by PostgreSQL 18 and this relay runs PostgreSQL ${PG_MAJOR}, which cannot open it. Run: relay db upgrade --dir ${dir}`);
    expect(readdirSync(dir)).toEqual(before);
  });

  it("names the plain command for relay's own directory, and quotes a path a shell would split", () => {
    expect(upgradeCommand(DEFAULT_PGLITE_FILE)).toBe("relay db upgrade");
    expect(new DbVersionError(DEFAULT_PGLITE_FILE, 18).message).toMatch(/Run: relay db upgrade$/);
    expect(upgradeCommand("/Users/pat/My Data/relay.pglite")).toBe("relay db upgrade --dir '/Users/pat/My Data/relay.pglite'");
    expect(upgradeCommand("/srv/it's/relay.pglite")).toBe(`relay db upgrade --dir '/srv/it'\\''s/relay.pglite'`);
  });

  it("from a newer relay asks for a newer relay, not for an upgrade of the data", async () => {
    const dir = stub(PG_MAJOR + 1);
    const err = (await openDb({ file: dir }).catch((e: unknown) => e)) as DbVersionError;
    expect(err).toBeInstanceOf(DbVersionError);
    expect(err.upgradable).toBe(false);
    expect(err.message).toContain("Update relay");
    expect(err.message).not.toContain("relay db upgrade");
    await expect(upgradeDataDir({ dir, mode: "copy", cacheDir: join(scratch, "cache"), pack: neverPack })).rejects.toBeInstanceOf(DbVersionError);
  });
});

describe("an upgrade that stopped between its last two steps", () => {
  /** The old directory already renamed to its backup, the new one still under its building name. */
  function cut(): string {
    const dir = stub(18);
    renameSync(dir, backupDir(dir, 18));
    mkdirSync(stagingDir(dir));
    writeFileSync(join(stagingDir(dir), "PG_VERSION"), `${PG_MAJOR}\n`);
    return dir;
  }

  it("is not taken for a machine with no database: nothing opens an empty one in its place", async () => {
    const dir = cut();
    expect(interruptedUpgrade(dir)).toEqual({ staging: stagingDir(dir), backup: backupDir(dir, 18), from: 18 });
    const err = (await openDb({ file: dir }).catch((e: unknown) => e)) as DbVersionError;
    expect(err).toBeInstanceOf(DbVersionError);
    expect(err.upgradable).toBe(true);
    expect(err.message).toBe(`the upgrade of the database at ${dir} stopped before its last step, and the new database is not in place yet. Run: relay db upgrade --dir ${dir}`);
    expect(existsSync(dir)).toBe(false);
  });

  it("is finished by the same command, with no engine fetched", async () => {
    const dir = cut();
    const r = await upgradeDataDir({ dir, mode: "copy", cacheDir: join(scratch, "cache-cut"), pack: neverPack });
    expect(r).toEqual({ action: "finished", dir, from: 18, to: PG_MAJOR, backup: backupDir(dir, 18) });
    expect(dataDirVersion(dir)).toBe(PG_MAJOR);
    expect(existsSync(stagingDir(dir))).toBe(false);
    expect(interruptedUpgrade(dir)).toBeUndefined();
  });

  it("is not what a building directory beside a database in place means, nor one with no backup", () => {
    const inPlace = stub(18);
    mkdirSync(stagingDir(inPlace));
    writeFileSync(join(stagingDir(inPlace), "PG_VERSION"), `${PG_MAJOR}\n`);
    expect(interruptedUpgrade(inPlace)).toBeUndefined();
    const alone = fresh();
    mkdirSync(stagingDir(alone), { recursive: true });
    writeFileSync(join(stagingDir(alone), "PG_VERSION"), `${PG_MAJOR}\n`);
    expect(interruptedUpgrade(alone)).toBeUndefined();
  });
});

describe("a directory another process has open", () => {
  const children: ChildProcess[] = [];
  afterAll(() => {
    for (const c of children) c.kill("SIGKILL");
  });

  /** A process that opens a file under `dir` and keeps it open, as an engine keeps its relation files. */
  async function holder(dir: string): Promise<ChildProcess> {
    const child = spawn(process.execPath, ["-e", "require('node:fs').openSync(process.argv[1], 'r'); console.log('open'); setInterval(() => {}, 1000);", join(dir, "PG_VERSION")], { stdio: ["ignore", "pipe", "inherit"] });
    children.push(child);
    await new Promise<void>((done, fail) => {
      child.stdout!.once("data", () => done());
      child.once("exit", () => fail(new Error("the holder exited before it opened the file")));
    });
    return child;
  }

  const gone = (child: ChildProcess): Promise<void> =>
    new Promise((done) => {
      child.once("exit", () => done());
      child.kill("SIGKILL");
    });

  it("is found by the process that holds it, and is not upgraded or set aside while it does", async () => {
    const dir = stub(18);
    const child = await holder(dir);
    expect(dirHolders(dir)).toEqual([child.pid]);
    for (const mode of ["copy", "fresh"] as const) {
      const err = (await upgradeDataDir({ dir, mode, cacheDir: join(scratch, "cache-held"), pack: neverPack }).catch((e: unknown) => e)) as Error;
      expect(err).toBeInstanceOf(DbUpgradeError);
      expect(err.message).toContain(`is open in another process (pid ${child.pid}; \`ps -p ${child.pid}\` shows it)`);
      expect(err.message).toContain("nothing was changed");
    }
    expect(readdirSync(join(dir, ".."))).toEqual(["relay.pglite"]);
    await gone(child);
    expect(dirHolders(dir)).toEqual([]);
  });

  it("has no holders when it is not there, and this process is never one", async () => {
    expect(dirHolders(join(scratch, "absent"))).toEqual([]);
    const dir = fresh();
    const db = await openDb({ file: dir });
    try {
      expect(dirHolders(dir)).toEqual([]);
    } finally {
      await db.close();
    }
  });
});

describe("fetching the old engine", () => {
  it("unpacks nothing from a tarball that is not the pinned one", async () => {
    const into = join(scratch, "tampered");
    mkdirSync(into);
    const tampered: Pack = async (_spec, dest) => {
      const file = join(dest, "pglite.tgz");
      writeFileSync(file, "not the package");
      return file;
    };
    await expect(fetchOldEngine(OLD_ENGINES[18]!, into, { pack: tampered })).rejects.toThrow(/is not the package relay was tested with.*it was not unpacked/);
    expect(readdirSync(into)).toEqual([]);
  });

  it("says that the registry is needed when the fetch fails, and leaves nothing behind", async () => {
    const offline: Pack = async () => {
      throw new DbUpgradeError("could not fetch @electric-sql/pglite@0.5.17 from the npm registry with `npm pack` (ENOTFOUND); nothing was changed");
    };
    const dir = stub(18);
    const cacheDir = join(scratch, "offline");
    await expect(upgradeDataDir({ dir, mode: "copy", cacheDir, pack: offline })).rejects.toThrow(/npm registry/);
    expect(dataDirVersion(dir)).toBe(18);
    expect(readdirSync(join(dir, ".."))).toEqual(["relay.pglite"]);
    expect(readdirSync(cacheDir)).toEqual([]);
  });
});

describe.skipIf(noEngine)("relay db upgrade", () => {
  let engine: FetchedEngine;
  let template: string;
  let templateAtV5: string;
  /** The demo decision's embedding as the old engine prints it: the new one must print the same. */
  let vectorAsStored: string;
  const cacheDir = join(scratch, "cache");
  const embedding = Array.from({ length: 1536 }, (_, i) => (i === 7 ? 1 : i % 2 ? 0.001953125 : -0.3333333));
  const awkward = "tabs\there, a line\nbreak, a back\\slash, quotes ' \" and é ✓ 日本";

  /** The 0.5.17 engine on a directory: how every PostgreSQL 18 directory in this suite is written. */
  async function openOld(dir: string): Promise<{ pg: PGliteLike; db: Db }> {
    const { PGlite } = (await import(pathToFileURL(engine.pglite).href)) as { PGlite: { create(o: unknown): Promise<PGliteLike> } };
    const { vector } = (await import(pathToFileURL(engine.vector).href)) as { vector: unknown };
    mkdirSync(join(dir, ".."), { recursive: true });
    const pg = await PGlite.create({ dataDir: dir, extensions: { vector } });
    return { pg, db: pgliteDb(pg) };
  }

  /** A copy of a template directory, so each case upgrades its own. */
  function copyOf(source: string): string {
    const dir = fresh();
    cpSync(source, dir, { recursive: true });
    return dir;
  }

  const upgrade = (dir: string, log?: (m: string) => void) => upgradeDataDir({ dir, mode: "copy", cacheDir, pack, ...(log ? { log } : {}) });

  beforeAll(async () => {
    const engineDir = join(scratch, "engine");
    mkdirSync(engineDir);
    engine = await fetchOldEngine(OLD_ENGINES[18]!, engineDir, { pack });

    // a local-mode database as relay wrote it until now: memory, the feed, a project with digests, a setting
    template = fresh();
    const { db } = await openOld(template);
    await migrate(db);
    await projects.upsertProject(db, { slug: "demo", repo: "acme/demo", path: "/src/demo" });
    await projects.upsertFileDigests(db, "demo", [{ path: "src/a.ts", sha256: "a".repeat(64), size: 10 }, { path: "src/b.ts", sha256: "b".repeat(64), size: 20 }]);
    await memory.addDecision(db, { project: "demo", text: "We use vitest because it runs PGlite in-process", source: "human", embedding });
    await memory.addDecision(db, { project: null, text: awkward, source: "claude", sourceRef: "session-1" });
    await memory.upsertPreference(db, { key: "tests", scope: "project", scope_id: "demo", value: "vitest", reason: awkward });
    for (let i = 0; i < 5; i++) await events.writeEvent(db, { kind: "step.usage", actor: "agent:claude", summary: `run ${i}`, project: "demo", tokens_in: 9_007_199_254_740 + i, cost_equiv: 0.123456, payload: { n: i, nested: { text: awkward } } });
    // ids that were handed out and are gone: the sequence must go on from 5, not from the highest id left
    await db.exec("DELETE FROM events WHERE id > 3");
    await db.query("INSERT INTO settings (key, value, sealed) VALUES ($1, $2, true)", ["github.app", "v1:c2VhbGVk"]);
    vectorAsStored = (await db.query<{ e: string }>("SELECT embedding::text AS e FROM decisions WHERE project = 'demo'"))[0]!.e;
    await db.close();
    expect(dataDirVersion(template)).toBe(18);
    // what directories made by earlier 0.5 releases have: the machine's time zone in their settings, where a new
    // directory is UTC. The old engine then prints every timestamp in another zone than the new one reads it back in.
    appendFileSync(join(template, "postgresql.conf"), "\ntimezone = 'Etc/GMT+5'\n");

    // the same engine with relay's schema as it was at migration 5
    templateAtV5 = fresh();
    const early = await openOld(templateAtV5);
    await migrate(early.db, { to: 5 });
    await projects.upsertProject(early.db, { slug: "early", repo: "acme/early" });
    await memory.addDecision(early.db, { project: "early", text: "kept from schema v5" });
    await early.db.close();
  }, 180_000);

  it("the template keeps its own time zone, as a directory from an earlier 0.5 release does", async () => {
    const old = await openOld(copyOf(template));
    expect(await old.db.query("SHOW TimeZone")).toEqual([{ TimeZone: "Etc/GMT+5" }]);
    await old.db.close();
  });

  it("copies every row into a directory this relay opens, and keeps the old one beside it", async () => {
    const dir = copyOf(template);
    const logged: string[] = [];
    const r = await upgrade(dir, (m) => logged.push(m));

    expect(r).toMatchObject({ action: "copied", dir, from: 18, to: PG_MAJOR, backup: `${dir}.pg18`, schema: LATEST, left: [] });
    const rows = Object.fromEntries(r.tables!.map((t) => [t.name, t.rows]));
    expect(rows).toMatchObject({ projects: 1, file_digests: 2, decisions: 2, preferences: 1, events: 3, settings: 1, meta: 1, tokens: 0 });
    expect(logged).toContain("copied events: 3 rows");
    expect(dataDirVersion(dir)).toBe(PG_MAJOR);
    expect(dataDirVersion(r.backup!)).toBe(18);
    expect(existsSync(stagingDir(dir))).toBe(false);
    // the old engine was fetched for this run and is gone again
    expect(logged).toContain("fetching @electric-sql/pglite@0.5.17 (the engine that reads PostgreSQL 18 directories)");
    expect(readdirSync(cacheDir)).toEqual([]);

    const db = await openDb({ file: dir });
    try {
      expect(await currentVersion(db)).toBe(LATEST);
      expect((await projects.getProject(db, "demo"))?.repo).toBe("acme/demo");
      expect((await db.query<{ path: string; sha256: string }>("SELECT path, sha256 FROM file_digests ORDER BY path")).map((d) => d.path)).toEqual(["src/a.ts", "src/b.ts"]);

      // text with every character COPY escapes, a vector to full float precision, and the generated full-text column
      const decisions = await memory.listDecisions(db, null, { current: true });
      expect(decisions.map((d) => d.text)).toContain(awkward);
      const stored = await db.query<{ e: string }>("SELECT embedding::text AS e FROM decisions WHERE project = 'demo'");
      expect(stored[0]!.e).toBe(vectorAsStored);
      expect((JSON.parse(stored[0]!.e) as number[]).map(Math.fround)).toEqual(embedding.map(Math.fround));
      expect((await memory.searchDecisions(db, "demo", embedding, 1))[0]?.text).toContain("vitest");
      expect((await memory.searchDecisions(db, "demo", "vitest", 1))[0]?.text).toContain("vitest");
      expect(await memory.listPreferences(db, "project", "demo")).toMatchObject([{ key: "tests", value: "vitest", reason: awkward }]);

      // int8 beyond 32 bits, numeric, jsonb
      const feed = await db.query<{ id: string; tokens_in: string; cost_equiv: string; payload: { n: number; nested: { text: string } } }>("SELECT id::text, tokens_in::text, cost_equiv::text, payload FROM events ORDER BY id");
      expect(feed.map((e) => e.id)).toEqual(["1", "2", "3"]);
      expect(feed[2]).toMatchObject({ tokens_in: "9007199254742", cost_equiv: "0.123456", payload: { n: 2, nested: { text: awkward } } });
      expect(await db.query("SELECT key, value, sealed FROM settings")).toEqual([{ key: "github.app", value: "v1:c2VhbGVk", sealed: true }]);

      // the sequences go on from where the old database left them
      const next = await events.writeEvent(db, { kind: "external.test", actor: "human:test", summary: "after the upgrade" });
      expect(Number(next?.id)).toBe(6);
      const decided = await memory.addDecision(db, { project: "demo", text: "after the upgrade" });
      expect(Number(decided.id)).toBe(3);
      // and a foreign key is enforced again once the copy is over
      await expect(db.query("INSERT INTO file_digests (project, path, sha256) VALUES ('nobody', 'x', 'y')")).rejects.toThrow(/foreign key/);
    } finally {
      await db.close();
    }

    // the backup is the database as it was: the engine that wrote it still reads it
    const old = await openOld(r.backup!);
    expect(await old.db.query("SELECT count(*)::int AS n FROM events")).toEqual([{ n: 3 }]);
    await old.db.close();
  });

  it("keeps each moment in time across the two engines' time zones", async () => {
    const dir = copyOf(template);
    const old = await openOld(dir);
    const before = await old.db.query<{ id: string; at: string }>("SELECT id::text, extract(epoch FROM ts)::text AS at FROM events ORDER BY id");
    await old.db.close();
    await upgrade(dir);
    const db = await openDb({ file: dir });
    try {
      expect(await db.query("SELECT id::text, extract(epoch FROM ts)::text AS at FROM events ORDER BY id")).toEqual(before);
    } finally {
      await db.close();
    }
  });

  it("carries a database at an older schema across at that schema, and the migrations go on from there", async () => {
    const dir = copyOf(templateAtV5);
    const r = await upgrade(dir);
    expect(r).toMatchObject({ action: "copied", schema: 5 });
    const db = await openDb({ file: dir });
    try {
      expect(await currentVersion(db)).toBe(5);
      expect(await migrate(db)).toBe(LATEST);
      expect((await memory.listDecisions(db, "early", { current: true })).map((d) => d.text)).toEqual(["kept from schema v5"]);
    } finally {
      await db.close();
    }
  });

  it("carries relay's own tables and names everything else the database holds, which stays in the old directory", async () => {
    const dir = copyOf(template);
    const old = await openOld(dir);
    await old.db.exec(`
      CREATE TABLE notes (id serial PRIMARY KEY, body text);
      INSERT INTO notes (body) VALUES ('mine');
      ALTER TABLE decisions ADD COLUMN stars int DEFAULT 0;
      CREATE VIEW loud AS SELECT upper(text) AS text FROM decisions;
      CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
      CREATE TRIGGER touch_events BEFORE UPDATE ON events FOR EACH ROW EXECUTE FUNCTION touch();
      CREATE INDEX events_by_summary ON events (summary);
    `);
    await old.db.close();

    const r = await upgrade(dir);
    expect(r.action).toBe("copied");
    // the table is named once, without its columns, key, index and sequence
    expect(r.left).toEqual(["column decisions.stars", "function touch", "index events_by_summary", "table notes", "trigger events.touch_events", "view loud"]);
    expect(r.tables!.map((t) => t.name)).not.toContain("notes");

    const db = await openDb({ file: dir });
    try {
      expect((await memory.listDecisions(db, null, { current: true })).map((d) => d.text)).toContain(awkward);
      expect(await db.query("SELECT to_regclass('public.notes')::text AS t")).toEqual([{ t: null }]);
    } finally {
      await db.close();
    }
    const again = await openOld(r.backup!);
    expect(await again.db.query("SELECT body FROM notes")).toEqual([{ body: "mine" }]);
    await again.db.close();
  });

  it("goes ahead over the postmaster.pid a killed process left, since no process has the directory open", async () => {
    const dir = copyOf(template);
    writeFileSync(join(dir, "postmaster.pid"), "-42\n/pglite/data\n");
    expect((await upgrade(dir)).action).toBe("copied");
    expect(dataDirVersion(dir)).toBe(PG_MAJOR);
  });

  it("does not write over the backup of an earlier upgrade", async () => {
    const dir = copyOf(template);
    mkdirSync(backupDir(dir, 18));
    await expect(upgrade(dir)).rejects.toThrow(/\.pg18 already exists/);
    expect(dataDirVersion(dir)).toBe(18);
  });

  it("clears what a run that failed midway left before it builds the new directory", async () => {
    const dir = copyOf(template);
    mkdirSync(stagingDir(dir));
    writeFileSync(join(stagingDir(dir), "PG_VERSION"), "18\n");
    const r = await upgrade(dir);
    expect(r.action).toBe("copied");
    expect(existsSync(stagingDir(dir))).toBe(false);
  });

  it("--fresh sets the directory aside and starts an empty database, without the old engine", async () => {
    const dir = copyOf(template);
    const r = await upgradeDataDir({ dir, mode: "fresh", cacheDir: join(scratch, "never-fetched"), pack: neverPack });
    expect(r).toMatchObject({ action: "fresh", from: 18, to: PG_MAJOR, backup: `${dir}.pg18`, schema: LATEST });
    expect(existsSync(join(scratch, "never-fetched"))).toBe(false);
    expect(dataDirVersion(r.backup!)).toBe(18);
    const db = await openDb({ file: dir });
    try {
      expect(await currentVersion(db)).toBe(LATEST);
      expect(await projects.listProjects(db)).toEqual([]);
    } finally {
      await db.close();
    }
  });

  it("has nothing to do for a directory that is not there or is already this relay's", async () => {
    const absent = fresh();
    expect(await upgradeDataDir({ dir: absent, mode: "copy", cacheDir, pack: neverPack })).toMatchObject({ action: "none", reason: `there is no database at ${absent} yet` });
    expect(existsSync(absent)).toBe(false);
    const current = fresh();
    await (await openDb({ file: current })).close();
    expect(await upgradeDataDir({ dir: current, mode: "copy", cacheDir, pack: neverPack })).toMatchObject({ action: "none", from: PG_MAJOR });
    expect(existsSync(backupDir(current, PG_MAJOR))).toBe(false);
  });
});

describe("the sandbox", () => {
  it("denies a lane the backup and the directory the upgrade builds in, by the names the upgrade uses", async () => {
    const { SANDBOX_DENIED_DIRS } = await import("../src/lanes/sandbox.ts");
    const own = "~/.harness/relay.pglite";
    expect(SANDBOX_DENIED_DIRS).toContain(own);
    for (const major of Object.keys(OLD_ENGINES)) expect(SANDBOX_DENIED_DIRS).toContain(backupDir(own, Number(major)));
    expect(SANDBOX_DENIED_DIRS).toContain(stagingDir(own));
  });
});
