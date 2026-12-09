/**
 * Carrying an embedded database across a PostgreSQL major (`relay db upgrade`).
 *
 * A PGlite release is one PostgreSQL major and opens only its own data directories, so a directory written by the
 * previous one has to be read with the engine that wrote it. That engine is not a dependency of relay: it is needed
 * once, by a machine that has such a directory, so `fetchOldEngine` gets it from the npm registry when the upgrade
 * runs, into a directory that is deleted afterwards, and unpacks it only if the tarball's sha512 is the one pinned
 * here (the hashes relay's own lockfile held while that version was its dependency). Shipping it instead would put
 * 26 MB of a second Postgres in every install for as long as the upgrade is supported.
 *
 * The copy is logical, not a file conversion: the new directory gets its schema from relay's own migrations, run up
 * to the version the old database is at, and then every table's rows through `COPY`, the sequences' positions, and
 * a check that each table reads back the rows the old one wrote, byte for byte. What the old database holds that
 * relay's schema does not (a table someone added) is not carried and is named in the result. Only then are the
 * directories swapped; the old one stays beside the new one as `<dir>.pg<major>`. Until the swap the old directory
 * is in its place, opened only the way every relay command opened it, so a failure at any step leaves the machine
 * with the database it had.
 *
 * PGlite takes no lock on a directory, and a second process writing into one that is being swapped would corrupt
 * the new database. So the upgrade asks the system which processes have files under the directory open
 * (`dirHolders`) and does not start, or swap, while any does.
 */
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync } from "node:fs";
import { delimiter, dirname, join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { type Log, noopLog } from "../util.ts";
import { backupDir, createPglite, dataDirVersion, DbVersionError, interruptedUpgrade, PG_MAJOR, pgliteDb, stagingDir, type PGliteLike } from "./client.ts";
import { loadMigrations, migrate } from "./migrate.ts";

const run = promisify(execFile);

// ---------- the old engine ----------

export interface EnginePackage {
  name: string;
  version: string;
  /** The npm tarball's sha512, as a lockfile writes it. */
  integrity: string;
}

/** The PGlite build that reads data directories of one PostgreSQL major, with the pgvector build made for it. */
export interface OldEngine {
  pg: number;
  pglite: EnginePackage;
  vector: EnginePackage;
}

/** The engines relay can read an older directory with, by the PostgreSQL major in the directory's `PG_VERSION`. */
export const OLD_ENGINES: Record<number, OldEngine> = {
  18: {
    pg: 18,
    pglite: { name: "@electric-sql/pglite", version: "0.5.17", integrity: "sha512-8SvKjiUjaU+0O0dbxjOfN+jXz14TEqDWbwDkYOW1aQ11y/ph2JvFVI27ABBo5nfw+ZfSqy4hKCNlbnbB1TDE+g==" },
    vector: { name: "@electric-sql/pglite-pgvector", version: "0.0.18", integrity: "sha512-G2d2rFS/rsRTXl7fvTuVIhD/fA6MIdDQB3l/xzIyRcDIVUl4KAcAEcqXPPTAXwJlqLViNGHFX+d1yn63V91xpQ==" },
  },
};

/** Puts the tarball of `name@version` into the empty directory `dest` and returns its path. */
export type Pack = (spec: string, dest: string) => Promise<string>;

/** Something `relay db upgrade` could not do. The message says what, and that the database is as it was. */
export class DbUpgradeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DbUpgradeError";
  }
}

const firstLine = (e: unknown): string => {
  const text = (e as { stderr?: string }).stderr?.trim() || (e instanceof Error ? e.message : String(e));
  return (text.split("\n").find((l) => l.trim()) ?? text).slice(0, 200);
};

/**
 * `npm pack <spec>`: npm is how relay itself reached this machine, and it brings the registry, proxy and
 * certificate settings of the user's own npm configuration with it. The npm beside the running Node is preferred,
 * so a service's short PATH does not matter.
 */
export const npmPack: Pack = async (spec, dest) => {
  const nodeDir = dirname(process.execPath);
  const npm = existsSync(join(nodeDir, "npm")) ? join(nodeDir, "npm") : "npm";
  try {
    await run(npm, ["pack", spec, "--pack-destination", dest, "--loglevel", "error"], { cwd: dest, timeout: 300_000, env: { ...process.env, PATH: `${nodeDir}${delimiter}${process.env.PATH ?? ""}` } });
  } catch (e) {
    throw new DbUpgradeError(`could not fetch ${spec} from the npm registry with \`npm pack\` (${firstLine(e)}). The upgrade reads the old database with that engine, so it needs the registry once; nothing was changed`);
  }
  const tarballs = readdirSync(dest).filter((f) => f.endsWith(".tgz"));
  if (tarballs.length !== 1) throw new DbUpgradeError(`\`npm pack ${spec}\` left ${tarballs.length} tarballs in ${dest}, expected one; nothing was changed`);
  return join(dest, tarballs[0]!);
};

const integrityOf = (file: string): string => `sha512-${createHash("sha512").update(readFileSync(file)).digest("base64")}`;

/** The ES module entry of each package of an engine unpacked by `fetchOldEngine`. */
export interface FetchedEngine {
  pglite: string;
  vector: string;
}

/**
 * The old engine, fetched and unpacked into `into`, a directory the caller made and deletes. Every tarball is hashed
 * here, each time: one whose sha512 is not the pinned one is not unpacked.
 */
export async function fetchOldEngine(engine: OldEngine, into: string, deps: { pack?: Pack; log?: Log } = {}): Promise<FetchedEngine> {
  const pack = deps.pack ?? npmPack;
  const log = deps.log ?? noopLog;
  const place = (p: EnginePackage): string => join(into, "node_modules", ...p.name.split("/"));
  for (const p of [engine.pglite, engine.vector]) {
    log(`fetching ${p.name}@${p.version} (the engine that reads PostgreSQL ${engine.pg} directories)`);
    const tmp = mkdtempSync(join(into, "fetch-"));
    try {
      const tarball = await pack(`${p.name}@${p.version}`, tmp);
      const got = integrityOf(tarball);
      if (got !== p.integrity) throw new DbUpgradeError(`${p.name}@${p.version} from the registry is not the package relay was tested with (its sha512 is ${got.slice(0, 23)}…, expected ${p.integrity.slice(0, 23)}…); it was not unpacked and nothing was changed`);
      mkdirSync(place(p), { recursive: true });
      try {
        await run("tar", ["-xzf", tarball, "-C", place(p), "--strip-components=1"]);
      } catch (e) {
        throw new DbUpgradeError(`could not unpack ${p.name}@${p.version} with tar (${firstLine(e)}); nothing was changed`);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  return { pglite: join(place(engine.pglite), "dist", "index.js"), vector: join(place(engine.vector), "dist", "index.js") };
}

// ---------- who has the directory open ----------

/**
 * The processes, other than this one, that have a file under `dir` open: an engine keeps its relation and WAL files
 * open for as long as it runs. On Linux from `/proc/<pid>/fd`, elsewhere from `lsof`; undefined when neither can be
 * asked, and then the caller has only `postmaster.pid` to go by. Processes of other users are not visible.
 */
export function dirHolders(dir: string): number[] | undefined {
  let real: string;
  try {
    real = realpathSync(dir);
  } catch {
    return [];
  }
  const under = (path: string): boolean => path === real || path.startsWith(real + sep);
  const pids = new Set<number>();
  if (process.platform === "linux") {
    let procs: string[];
    try {
      procs = readdirSync("/proc").filter((n) => /^\d+$/.test(n));
    } catch {
      return undefined;
    }
    for (const pid of procs) {
      let fds: string[];
      try {
        fds = readdirSync(`/proc/${pid}/fd`);
      } catch {
        continue; // another user's process, or one that just exited
      }
      for (const fd of fds) {
        try {
          if (under(readlinkSync(`/proc/${pid}/fd/${fd}`))) {
            pids.add(Number(pid));
            break;
          }
        } catch {
          /* closed since the listing */
        }
      }
    }
  } else {
    // `+D` walks the directory; `-F p` prints one `p<pid>` line per process. lsof exits 1 when it has warnings or
    // finds nothing, so only its output is read.
    const lsof = existsSync("/usr/sbin/lsof") ? "/usr/sbin/lsof" : "lsof";
    const r = spawnSync(lsof, ["-F", "p", "+D", real], { encoding: "utf8", timeout: 60_000 });
    if (r.error) return undefined;
    for (const m of (r.stdout ?? "").matchAll(/^p(\d+)$/gm)) pids.add(Number(m[1]));
  }
  pids.delete(process.pid);
  return [...pids].sort((a, b) => a - b);
}

/** Stop while another process has the directory open; a `postmaster.pid` with no such process is what a killed one left. */
function refuseWhileHeld(dir: string, when: string): void {
  const holders = dirHolders(dir);
  if (holders?.length) {
    const many = holders.length > 1;
    throw new DbUpgradeError(
      `the database at ${dir} ${when} open in ${many ? "other processes" : "another process"} (pid ${holders.join(", ")}; \`ps -p ${holders.join(",")}\` shows ${many ? "them" : "it"}): an agent session's relay MCP server, relay work or a local web app. Stop ${many ? "them" : "it"} and run this again; nothing was changed`,
    );
  }
  const pidFile = join(dir, "postmaster.pid");
  if (holders === undefined && existsSync(pidFile)) {
    throw new DbUpgradeError(`the database at ${dir} has a postmaster.pid, which a process leaves while it has the directory open or when it is killed, and this system has no /proc and no lsof to tell which. Stop every relay process, delete ${pidFile} and run this again; nothing was changed`);
  }
}

// ---------- the copy ----------

/** PGlite's query with the virtual file `/dev/blob`, which is how `COPY` hands rows out of one engine and into another. */
type Raw = Omit<PGliteLike, "query"> & { query<T>(sql: string, params?: unknown[], options?: { blob?: Blob }): Promise<{ rows: T[]; blob?: Blob }> };

async function openOld(engine: FetchedEngine, dir: string): Promise<Raw> {
  // computed specifiers: a bundler must leave these two imports for the runtime
  const { PGlite } = (await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ pathToFileURL(engine.pglite).href)) as { PGlite: { create(o: unknown): Promise<Raw> } };
  const { vector } = (await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ pathToFileURL(engine.vector).href)) as { vector: unknown };
  return PGlite.create({ dataDir: dir, extensions: { vector } });
}

const ident = (name: string): string => `"${name.replace(/"/g, '""')}"`;

/**
 * Text output that does not depend on either engine's settings, so what one writes the other reads and writes back
 * the same. The time zone is the one that differs in practice: a directory keeps the zone it was initialised with in
 * its `postgresql.conf` (older PGlite releases wrote the machine's), and a new directory is UTC.
 */
const SESSION = "SET TimeZone = 'UTC'; SET DateStyle = 'ISO, MDY'; SET IntervalStyle = 'postgres'; SET extra_float_digits = 1; SET bytea_output = 'hex';";

/**
 * Every object a person could have added to a database: tables, their columns and constraints, views, indexes,
 * sequences, triggers, functions and schemas, leaving out what an extension owns. `parent` is the table an object
 * belongs to. Compared by kind and name between the old database and relay's schema at the same version: definitions
 * print differently across majors, names do not.
 */
const OBJECTS = `
  WITH ns AS (SELECT oid, nspname, CASE WHEN nspname = 'public' THEN '' ELSE nspname || '.' END AS q FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname <> 'information_schema'),
       rel AS (SELECT c.oid, c.relkind, ns.q || c.relname AS name FROM pg_class c JOIN ns ON ns.oid = c.relnamespace)
  SELECT 'schema' AS kind, nspname AS name, NULL::text AS parent FROM ns WHERE nspname <> 'public'
  UNION ALL SELECT CASE WHEN relkind IN ('v', 'm') THEN 'view' ELSE 'table' END, name, NULL FROM rel WHERE relkind IN ('r', 'p', 'f', 'v', 'm')
  UNION ALL SELECT 'index', rel.name, t.name FROM pg_index i JOIN rel ON rel.oid = i.indexrelid JOIN rel t ON t.oid = i.indrelid
  UNION ALL SELECT 'sequence', rel.name, (SELECT t.name FROM pg_depend d JOIN rel t ON t.oid = d.refobjid WHERE d.classid = 'pg_class'::regclass AND d.objid = rel.oid AND d.deptype IN ('a', 'i') LIMIT 1) FROM rel WHERE rel.relkind = 'S'
  UNION ALL SELECT 'column', rel.name || '.' || a.attname, rel.name FROM pg_attribute a JOIN rel ON rel.oid = a.attrelid WHERE rel.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped
  UNION ALL SELECT 'constraint', rel.name || '.' || c.conname, rel.name FROM pg_constraint c JOIN rel ON rel.oid = c.conrelid
  UNION ALL SELECT 'trigger', rel.name || '.' || t.tgname, rel.name FROM pg_trigger t JOIN rel ON rel.oid = t.tgrelid WHERE NOT t.tgisinternal
  UNION ALL SELECT 'function', ns.q || p.proname, NULL FROM pg_proc p JOIN ns ON ns.oid = p.pronamespace WHERE NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
  ORDER BY 1, 2`;

interface DbObject {
  kind: string;
  name: string;
  parent: string | null;
}

const objectsOf = async (pg: Raw): Promise<DbObject[]> => (await pg.query<DbObject>(OBJECTS)).rows;
const label = (o: DbObject): string => `${o.kind} ${o.name}`;

/**
 * What `theirs` has that `ours` does not, as `kind name`. A table, view or schema that is not ours is named once:
 * its columns, constraints, indexes, triggers and sequences go with it.
 */
function notOurs(theirs: DbObject[], ours: Set<string>): string[] {
  const extra = theirs.filter((o) => !ours.has(label(o)));
  const whole = new Set(extra.filter((o) => o.kind === "table" || o.kind === "view").map((o) => o.name));
  const schemas = extra.filter((o) => o.kind === "schema").map((o) => `${o.name}.`);
  return extra.filter((o) => !(o.parent !== null && whole.has(o.parent)) && !(o.kind !== "schema" && schemas.some((s) => o.name.startsWith(s)))).map(label);
}

interface TableShape {
  name: string;
  /** The columns `COPY` carries: generated ones are computed again on the other side. */
  columns: string[];
}

/** The tables of the `public` schema, where relay's are, with their stored columns in order. */
async function tablesOf(pg: Raw): Promise<TableShape[]> {
  const cols = await pg.query<{ name: string; col: string | null }>(
    `SELECT c.relname AS name, a.attname AS col FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
     WHERE c.relkind = 'r' AND n.nspname = 'public' ORDER BY c.relname, a.attnum`,
  );
  const out = new Map<string, TableShape>();
  for (const r of cols.rows) {
    const t = out.get(r.name) ?? { name: r.name, columns: [] };
    if (r.col) t.columns.push(r.col);
    out.set(r.name, t);
  }
  return [...out.values()];
}

async function schemaVersionOf(pg: Raw): Promise<number> {
  const has = await pg.query<{ t: string | null }>("SELECT to_regclass('public.meta')::text AS t");
  if (!has.rows[0]?.t) return 0;
  const r = await pg.query<{ value: unknown }>("SELECT value FROM meta WHERE key = 'schema_version'");
  const v = r.rows[0]?.value;
  return typeof v === "number" ? v : typeof v === "string" ? Number(v) || 0 : 0;
}

const count = async (pg: Raw, table: string): Promise<number> => Number((await pg.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${ident(table)}`)).rows[0]!.n);

/**
 * Whether two `COPY` outputs hold the same rows. `COPY`'s text format is one row per line (a line break inside a
 * value is written escaped), and a table gives its rows back in whatever order it stored them, so the lines are
 * compared as a sorted list, byte for byte.
 */
async function sameRows(a: Blob, b: Blob): Promise<boolean> {
  if (a.size !== b.size) return false;
  const lines = async (blob: Blob): Promise<string> => Buffer.from(await blob.arrayBuffer()).toString("latin1").split("\n").sort().join("\n");
  return (await lines(a)) === (await lines(b));
}

export interface CopiedTable {
  name: string;
  rows: number;
}

interface Copied {
  schema: number;
  tables: CopiedTable[];
  left: string[];
}

/** Everything relay's schema has from `from` into the empty database `to`: the schema at the version `from` is at, then the rows. */
async function copyAcross(from: Raw, to: Raw, log: Log): Promise<Copied> {
  const schema = await schemaVersionOf(from);
  const latest = Math.max(0, ...loadMigrations().map((m) => m.version));
  if (schema > latest) throw new DbUpgradeError(`the database is at schema v${schema} and this relay knows up to v${latest}: a newer relay wrote it. Update relay, then run this again; nothing was changed`);
  await migrate(pgliteDb(to as PGliteLike), { to: schema });

  // what the old database has that relay's schema at this version does not: made by someone else, and not carried
  const ours = new Set((await objectsOf(to)).map(label));
  const left = notOurs(await objectsOf(from), ours);

  const target = new Map((await tablesOf(to)).map((t) => [t.name, new Set(t.columns)]));
  const source = (await tablesOf(from)).filter((t) => target.has(t.name)).map((t) => ({ name: t.name, columns: t.columns.filter((c) => target.get(t.name)!.has(c)) }));

  await from.exec(SESSION);
  // replica role: rows go in as they are, with no foreign-key check per row and in any table order
  await to.exec(`${SESSION} SET session_replication_role = replica;`);
  // rows a migration seeds are replaced by what the old database holds, so the two end up the same
  if (target.size) await to.exec(`TRUNCATE ${[...target.keys()].map(ident).join(", ")} CASCADE`);

  const tables: CopiedTable[] = [];
  for (const t of source) {
    const rows = await count(from, t.name);
    if (rows > 0 && t.columns.length) {
      const copy = `COPY ${ident(t.name)} (${t.columns.map(ident).join(", ")})`;
      const out = (await from.query(`${copy} TO '/dev/blob'`)).blob;
      if (!out) throw new DbUpgradeError(`the old engine returned no data for ${t.name}; nothing was changed`);
      await to.query(`${copy} FROM '/dev/blob'`, [], { blob: out });
      const back = (await to.query(`${copy} TO '/dev/blob'`)).blob;
      if (!back || !(await sameRows(out, back))) throw new DbUpgradeError(`${t.name} does not read back from the new database as the old one wrote it; nothing was changed`);
    }
    const got = await count(to, t.name);
    if (got !== rows) throw new DbUpgradeError(`${t.name} has ${rows} rows in the old database and ${got} in the new one; nothing was changed`);
    tables.push({ name: t.name, rows });
    if (rows) log(`copied ${t.name}: ${rows} row${rows === 1 ? "" : "s"}`);
  }

  // a sequence that has handed out values goes on from where it was (pg_sequences shows NULL for one that has not)
  const seqs = await from.query<{ name: string; last: string }>("SELECT sequencename AS name, last_value::text AS last FROM pg_sequences WHERE schemaname = 'public' AND last_value IS NOT NULL");
  for (const s of seqs.rows) {
    if (!ours.has(`sequence ${s.name}`)) continue; // not relay's: named in `left`
    await to.query("SELECT setval($1::regclass, $2::bigint, true)", [`public.${ident(s.name)}`, s.last]);
  }
  await to.exec("RESET session_replication_role; ANALYZE;");
  return { schema, tables, left };
}

// ---------- the upgrade ----------

export interface UpgradeOptions {
  /** The data directory (`~/.harness/relay.pglite`). */
  dir: string;
  /**
   * `copy` carries every row across. `fresh` sets the directory aside and makes an empty database in its place,
   * with no old engine and no network.
   */
  mode: "copy" | "fresh";
  /** A directory to fetch the old engine under (`~/.harness/cache`); what is put there is deleted before this returns. */
  cacheDir: string;
  log?: Log;
  /** For tests: how a package tarball is obtained. */
  pack?: Pack;
}

export interface UpgradeResult {
  /**
   * `none`: there was nothing to upgrade, and `reason` says why. `finished`: an earlier run had stopped between its
   * last two steps, and this one put the new directory in place.
   */
  action: "none" | "copied" | "fresh" | "finished";
  dir: string;
  reason?: string;
  /** The PostgreSQL major the directory was written by, and the one it is at now. */
  from?: number;
  to: number;
  /** Where the old directory is now. */
  backup?: string;
  /** The schema version of the database in `dir`. */
  schema?: number;
  tables?: CopiedTable[];
  /** What the old database holds that relay's schema does not, as `kind name`: not carried, still in `backup`. */
  left?: string[];
}

export async function upgradeDataDir(opts: UpgradeOptions): Promise<UpgradeResult> {
  const log = opts.log ?? noopLog;
  const { dir } = opts;
  const cut = interruptedUpgrade(dir);
  if (cut) {
    // the copy was complete and closed before the old directory was renamed; only the second rename is missing
    renameSync(cut.staging, dir);
    return { action: "finished", dir, from: cut.from, to: PG_MAJOR, backup: cut.backup };
  }
  const found = dataDirVersion(dir);
  if (found === undefined) return { action: "none", dir, to: PG_MAJOR, reason: `there is no database at ${dir} yet` };
  if (found === PG_MAJOR) return { action: "none", dir, from: found, to: PG_MAJOR, reason: `the database at ${dir} is already PostgreSQL ${PG_MAJOR}` };
  if (found > PG_MAJOR) throw new DbVersionError(dir, found);

  const backup = backupDir(dir, found);
  if (existsSync(backup)) throw new DbUpgradeError(`${backup} already exists, from an earlier upgrade: move it away or delete it, then run this again; nothing was changed`);
  refuseWhileHeld(dir, "is");
  const staging = stagingDir(dir);
  rmSync(staging, { recursive: true, force: true }); // what a run that failed midway left

  if (opts.mode === "fresh") {
    renameSync(dir, backup);
    try {
      const pg = await createPglite(dir);
      try {
        const schema = await migrate(pgliteDb(pg));
        return { action: "fresh", dir, from: found, to: PG_MAJOR, backup, schema, tables: [] };
      } finally {
        await pg.close();
      }
    } catch (e) {
      rmSync(dir, { recursive: true, force: true });
      renameSync(backup, dir);
      throw e;
    }
  }

  const engine = OLD_ENGINES[found];
  if (!engine) throw new DbUpgradeError(`relay has no engine for a PostgreSQL ${found} directory (it reads ${Object.keys(OLD_ENGINES).join(", ")}); nothing was changed`);
  mkdirSync(opts.cacheDir, { recursive: true });
  const engineDir = mkdtempSync(join(opts.cacheDir, "old-engine-"));
  let copied: Copied;
  try {
    const fetched = await fetchOldEngine(engine, engineDir, { log, ...(opts.pack ? { pack: opts.pack } : {}) });
    log(`reading ${dir} with PostgreSQL ${found} (PGlite ${engine.pglite.version})`);
    let from: Raw | undefined;
    let to: Raw | undefined;
    try {
      from = await openOld(fetched, dir);
      to = (await createPglite(staging)) as Raw;
      copied = await copyAcross(from, to, log);
      // both engines write their last pages on close: the swap waits for that
      await to.close();
      to = undefined;
      await from.close();
      from = undefined;
      // a process that opened the directory while the copy ran would go on writing into whatever is at this path
      refuseWhileHeld(dir, "was");
    } catch (e) {
      await to?.close().catch(() => {});
      await from?.close().catch(() => {});
      rmSync(staging, { recursive: true, force: true });
      if (e instanceof DbUpgradeError) throw e;
      throw new DbUpgradeError(`the copy failed (${e instanceof Error ? e.message : String(e)}); nothing was changed, ${dir} is as it was`);
    }
  } finally {
    rmSync(engineDir, { recursive: true, force: true });
  }

  // between these two renames `interruptedUpgrade` describes the state, and a run of this command finishes it
  renameSync(dir, backup);
  renameSync(staging, dir);
  return { action: "copied", dir, from: found, to: PG_MAJOR, backup, schema: copied.schema, tables: copied.tables, left: copied.left };
}
