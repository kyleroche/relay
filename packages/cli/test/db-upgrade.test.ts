/** `relay db upgrade` and the `database` line of `relay doctor` for a directory an older relay wrote. The copy itself is tested in packages/core/test/db-upgrade.test.ts. */
import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DEFAULT_PGLITE_FILE, DbVersionError, PG_MAJOR, loadConfig, type HarnessConfig } from "@relay/core";
import { SITE_MODE_HOLDS, upgradeReport } from "../src/commands/db.ts";
import { databaseVersionCheck, workerMemoryNotice } from "../src/commands/probes.ts";

const ROOT = resolve(import.meta.dirname, "..", "..", "..");
const tmp = mkdtempSync(join(tmpdir(), "relay-cli-db-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/** A relay home whose database directory says PostgreSQL `major` wrote it. */
function homeWith(major: number | undefined, name: string): string {
  const home = join(tmp, name);
  mkdirSync(home, { recursive: true });
  if (major !== undefined) {
    mkdirSync(join(home, "relay.pglite"));
    writeFileSync(join(home, "relay.pglite", "PG_VERSION"), `${major}\n`);
  }
  return home;
}

/** The CLI as a checkout runs it, in local mode, on a home of its own. */
function relay(home: string, args: string[]) {
  const r = spawnSync(join(ROOT, "node_modules", ".bin", "tsx"), [join(ROOT, "packages", "cli", "src", "main.ts"), ...args], { encoding: "utf8", env: { ...process.env, RELAY_HOME: home, RELAY_SITE: "", RELAY_TOKEN: "", DATABASE_URL: "" }, timeout: 60_000 });
  return { out: r.stdout, err: r.stderr, status: r.status };
}

describe("relay doctor: the database line for another PostgreSQL major", () => {
  it("local mode: fails, says what the directory holds, and names the command", () => {
    const c = databaseVersionCheck(new DbVersionError(DEFAULT_PGLITE_FILE, 18), false, SITE_MODE_HOLDS);
    expect(c).toEqual({
      status: "fail",
      name: "database",
      detail: `pglite at ${DEFAULT_PGLITE_FILE} was written by PostgreSQL 18 and this relay runs PostgreSQL ${PG_MAJOR}; run: relay db upgrade (it holds this machine's memory, feed, projects and tokens, and every command that reads them fails until then; the old directory is kept as a backup)`,
    });
  });

  it("site mode: a warning that says what the machine keeps there, which is more than a cache", () => {
    const c = databaseVersionCheck(new DbVersionError(DEFAULT_PGLITE_FILE, 18), true, SITE_MODE_HOLDS);
    expect(c.status).toBe("warn");
    expect(c.detail).toContain("run: relay db upgrade (in site mode it holds relay link's file digests, the usage rows of this machine's own digests and step checks, and onboarded vendor guidance; relay link and relay steps check fail until then; the old directory is kept as a backup)");
  });

  it("a directory from a newer relay asks for a newer relay", () => {
    const c = databaseVersionCheck(new DbVersionError(DEFAULT_PGLITE_FILE, PG_MAJOR + 1), false, SITE_MODE_HOLDS);
    expect(c.status).toBe("fail");
    expect(c.detail).toContain("Update relay");
    expect(c.detail).not.toContain("relay db upgrade");
  });

  it("an upgrade that stopped before its last step: the same command finishes it", () => {
    const c = databaseVersionCheck(new DbVersionError(DEFAULT_PGLITE_FILE, 18, PG_MAJOR, true), false, SITE_MODE_HOLDS);
    expect(c).toEqual({ status: "fail", name: "database", detail: `the upgrade of the database at ${DEFAULT_PGLITE_FILE} stopped before its last step, and the new database is not in place yet. Run: relay db upgrade` });
  });
});

describe("a worker on a machine whose database needs the upgrade", () => {
  const cfg = (home: string, over: Partial<HarnessConfig> = {}): HarnessConfig => ({ ...loadConfig(), home, dbFile: join(home, "relay.pglite"), site: undefined, siteToken: undefined, databaseUrl: undefined, ...over });

  it("local mode: says at start that its memory is off, and why, with the command", () => {
    const home = homeWith(18, "worker-local");
    expect(workerMemoryNotice(cfg(home))).toBe(
      `this worker's memory is off, and its jobs run on the thread's brief alone: the database at ${join(home, "relay.pglite")} was written by PostgreSQL 18 and this relay runs PostgreSQL ${PG_MAJOR}, which cannot open it. Run: relay db upgrade --dir ${join(home, "relay.pglite")}`,
    );
  });

  it("says nothing when memory is the site's, when the database is this relay's, or when there is none yet", () => {
    expect(workerMemoryNotice(cfg(homeWith(18, "worker-site"), { site: "https://relay.example.com", siteToken: "t" }))).toBeUndefined();
    expect(workerMemoryNotice(cfg(homeWith(PG_MAJOR, "worker-current")))).toBeUndefined();
    expect(workerMemoryNotice(cfg(homeWith(undefined, "worker-new")))).toBeUndefined();
  });
});

describe("relay db upgrade: what it reports", () => {
  it("counts the rows it carried and says where the old directory is", () => {
    const lines = upgradeReport({ action: "copied", dir: "/h/relay.pglite", from: 18, to: 19, backup: "/h/relay.pglite.pg18", schema: 12, tables: [{ name: "events", rows: 221 }, { name: "meta", rows: 1 }, { name: "tokens", rows: 0 }], left: [] });
    expect(lines).toEqual([
      "upgraded /h/relay.pglite from PostgreSQL 18 to 19: 222 rows in 2 of 3 tables, each read back and compared, schema v12",
      "the old directory is kept at /h/relay.pglite.pg18; once relay works as before, delete it: rm -rf '/h/relay.pglite.pg18'",
    ]);
  });

  it("names what it did not carry, and where that still is", () => {
    const lines = upgradeReport({ action: "copied", dir: "/h/relay.pglite", from: 18, to: 19, backup: "/h/relay.pglite.pg18", schema: 12, tables: [{ name: "events", rows: 1 }], left: ["table notes", "view loud"] });
    expect(lines).toHaveLength(3);
    expect(lines[1]).toBe("not carried over, because relay's schema has none of them (they are still in the old directory): table notes, view loud");
  });

  it("says what a finished upgrade was", () => {
    expect(upgradeReport({ action: "finished", dir: "/h/relay.pglite", from: 18, to: 19, backup: "/h/relay.pglite.pg18" })).toEqual([
      "finished the upgrade that had stopped before its last step: /h/relay.pglite is the PostgreSQL 19 database it had built",
      "the old directory is kept at /h/relay.pglite.pg18; once relay works as before, delete it: rm -rf '/h/relay.pglite.pg18'",
    ]);
  });

  it("says what --fresh leaves behind", () => {
    const lines = upgradeReport({ action: "fresh", dir: "/h/relay.pglite", from: 18, to: 19, backup: "/h/relay.pglite.pg18", schema: 12, tables: [] });
    expect(lines[0]).toBe("set the PostgreSQL 18 directory aside and made an empty PostgreSQL 19 database at /h/relay.pglite, schema v12");
    expect(lines[1]).toBe(`no longer in use, and still in the old directory: ${SITE_MODE_HOLDS}; relay link digests each repo's files again the next time it runs there`);
    expect(lines[2]).toContain("/h/relay.pglite.pg18");
  });

  it("says when there is nothing to do", () => {
    expect(upgradeReport({ action: "none", dir: "/h/relay.pglite", to: 19, reason: "there is no database at /h/relay.pglite yet" })).toEqual(["nothing to upgrade: there is no database at /h/relay.pglite yet"]);
  });
});

describe("the relay command on a PostgreSQL 18 directory", () => {
  it("a command that needs the database fails with one line that names relay db upgrade, and writes nothing", () => {
    const home = homeWith(18, "needs-upgrade");
    const r = relay(home, ["recall", "anything", "--project", "demo"]);
    expect(r.status).toBe(1);
    expect(r.err.trim()).toBe(`relay: the database at ${join(home, "relay.pglite")} was written by PostgreSQL 18 and this relay runs PostgreSQL ${PG_MAJOR}, which cannot open it. Run: relay db upgrade`);
    expect(readdirSync(join(home, "relay.pglite"))).toEqual(["PG_VERSION"]);
  });

  it("--fresh is refused without a site: the database there is the machine's memory", () => {
    const home = homeWith(18, "fresh-local");
    const r = relay(home, ["db", "upgrade", "--fresh"]);
    expect(r.status).toBe(1);
    expect(r.err).toContain("without a site this one holds the machine's memory");
    expect(readdirSync(home)).toEqual(["relay.pglite"]);
  });

  it("an upgrade that stopped before its last step is not read as an empty machine, and the command finishes it", () => {
    const home = homeWith(18, "interrupted");
    renameSync(join(home, "relay.pglite"), join(home, "relay.pglite.pg18"));
    mkdirSync(join(home, "relay.pglite.upgrading"));
    writeFileSync(join(home, "relay.pglite.upgrading", "PG_VERSION"), `${PG_MAJOR}\n`);
    const refused = relay(home, ["recall", "anything", "--project", "demo"]);
    expect(refused.status).toBe(1);
    expect(refused.err.trim()).toBe(`relay: the upgrade of the database at ${join(home, "relay.pglite")} stopped before its last step, and the new database is not in place yet. Run: relay db upgrade`);
    const databases = (): string[] => readdirSync(home).filter((f) => f.startsWith("relay.pglite")).sort();
    expect(databases()).toEqual(["relay.pglite.pg18", "relay.pglite.upgrading"]);
    const r = relay(home, ["db", "upgrade"]);
    expect(r.status).toBe(0);
    expect(r.out.split("\n")[0]).toBe(`finished the upgrade that had stopped before its last step: ${join(home, "relay.pglite")} is the PostgreSQL ${PG_MAJOR} database it had built`);
    expect(databases()).toEqual(["relay.pglite", "relay.pglite.pg18"]);
  });

  it("has nothing to do on a machine with no database yet", () => {
    const home = homeWith(undefined, "empty");
    const r = relay(home, ["db", "upgrade"]);
    expect(r.status).toBe(0);
    expect(r.out.trim()).toBe(`nothing to upgrade: there is no database at ${join(home, "relay.pglite")} yet`);
  });
});
