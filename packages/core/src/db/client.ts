/**
 * One Postgres interface over two drivers. `DATABASE_URL` (or opts.url) selects `pg` over TCP (Neon in
 * production); otherwise an embedded PGlite with pgvector persists under ~/.harness/relay.pglite
 * (`:memory:` for tests). Placeholders are `$1..$n` for both. Driver differences that leak through the
 * row shape (int8 as string vs number, timestamptz as Date) are normalised by the helpers at the bottom.
 *
 * The embedded engine is one PostgreSQL major (`PG_MAJOR`) and opens only data directories of that major. A
 * directory written by another one is refused before the engine sees it, with the command that carries it
 * across (`relay db upgrade`, db/upgrade.ts).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

export interface Db {
  readonly driver: "pg" | "pglite";
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  exec(sql: string): Promise<void>;
  /** Runs fn inside BEGIN/COMMIT; the handle passed in must be used for every statement in the transaction. */
  transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export interface OpenDbOptions {
  /** Postgres connection string; defaults to process.env.DATABASE_URL. */
  url?: string;
  /** PGlite data directory; defaults to ~/.harness/relay.pglite (RELAY_HOME honoured). ':memory:' for tests. */
  file?: string;
}

export const DEFAULT_PGLITE_FILE = join(process.env.RELAY_HOME ?? join(homedir(), ".harness"), "relay.pglite");

/** The PostgreSQL major of the pinned PGlite (0.6 is PostgreSQL 19). A test holds it to what the engine writes. */
export const PG_MAJOR = 19;

/** The PostgreSQL major that wrote a data directory, from its `PG_VERSION` file; undefined when there is no such directory yet. */
export function dataDirVersion(dir: string): number | undefined {
  let text: string;
  try {
    text = readFileSync(join(dir, "PG_VERSION"), "utf8");
  } catch {
    return undefined;
  }
  const n = Number.parseInt(text.trim(), 10);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/** A path as a person can paste it into a shell. */
const shellWord = (path: string): string => (/^[\w@%+=:,./-]+$/.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`);

/** The command that upgrades the data directory at `dir`: the plain one for relay's own, `--dir` for any other. */
export const upgradeCommand = (dir: string): string => (dir === DEFAULT_PGLITE_FILE ? "relay db upgrade" : `relay db upgrade --dir ${shellWord(dir)}`);

/** Where `relay db upgrade` keeps the old directory: beside the new one, named for the major that wrote it. */
export const backupDir = (dir: string, major: number): string => `${dir}.pg${major}`;
/** Where `relay db upgrade` builds the new directory before the swap. */
export const stagingDir = (dir: string): string => `${dir}.upgrading`;

/**
 * An upgrade that stopped between its last two steps: the old directory is already the backup and the finished new
 * one is not yet in its place. Opening `dir` then would create an empty database where the machine's memory belongs.
 */
export function interruptedUpgrade(dir: string): { staging: string; backup: string; from: number } | undefined {
  const staging = stagingDir(dir);
  if (existsSync(dir) || dataDirVersion(staging) !== PG_MAJOR) return undefined;
  let beside: string[];
  try {
    beside = readdirSync(dirname(dir));
  } catch {
    return undefined;
  }
  const prefix = `${basename(dir)}.pg`;
  for (const name of beside) {
    const major = name.startsWith(prefix) ? Number(name.slice(prefix.length)) : Number.NaN;
    if (Number.isInteger(major) && dataDirVersion(join(dirname(dir), name)) === major) return { staging, backup: join(dirname(dir), name), from: major };
  }
  return undefined;
}

/**
 * A data directory this relay's embedded engine must not open as it is: another PostgreSQL major wrote it, or
 * (`interrupted`) its upgrade stopped before the new directory was in place.
 */
export class DbVersionError extends Error {
  constructor(readonly dir: string, readonly found: number, readonly expected: number = PG_MAJOR, readonly interrupted: boolean = false) {
    super(
      interrupted
        ? `the upgrade of the database at ${dir} stopped before its last step, and the new database is not in place yet. Run: ${upgradeCommand(dir)}`
        : found < expected
          ? `the database at ${dir} was written by PostgreSQL ${found} and this relay runs PostgreSQL ${expected}, which cannot open it. Run: ${upgradeCommand(dir)}`
          : `the database at ${dir} was written by PostgreSQL ${found}, newer than the PostgreSQL ${expected} this relay runs: a newer relay has used it. Update relay to that release or a later one`,
    );
    this.name = "DbVersionError";
  }
  /** True when `relay db upgrade` is the fix (an older directory, an interrupted upgrade); false when relay itself is the older one. */
  get upgradable(): boolean {
    return this.interrupted || this.found < this.expected;
  }
}

export class DbError extends Error {
  constructor(message: string, readonly sql: string) {
    super(message);
    this.name = "DbError";
  }
}

function wrap<T>(sql: string, p: Promise<T>): Promise<T> {
  return p.catch((e: unknown) => {
    throw new DbError(e instanceof Error ? e.message : String(e), sql);
  });
}

// ---------- pg (TCP) ----------

type PgPool = import("pg").Pool;
type PgClient = import("pg").PoolClient;

function pgQueryable(q: { query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }> }, nested: () => Db["transaction"]): Pick<Db, "query" | "exec" | "transaction"> {
  return {
    async query<T>(sql: string, params: unknown[] = []) {
      const r = await wrap(sql, q.query(sql, params));
      return r.rows as T[];
    },
    async exec(sql: string) {
      await wrap(sql, q.query(sql));
    },
    transaction: (fn) => nested()(fn),
  };
}

async function openPg(url: string): Promise<Db> {
  const { default: pg } = await import("pg");
  const pool: PgPool = new pg.Pool({ connectionString: url, max: 4 });
  // Sanity check the connection up front so a bad URL fails at open time, not on the first query.
  await wrap("SELECT 1", pool.query("SELECT 1"));

  const txOn = (client: PgClient): Db => {
    const inner: Db = {
      driver: "pg",
      ...pgQueryable(client, () => async (fn) => fn(inner)), // nested transaction = same connection, no savepoint
      close: async () => {},
    };
    return inner;
  };

  const db: Db = {
    driver: "pg",
    ...pgQueryable(pool, () => async (fn) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const out = await fn(txOn(client));
        await client.query("COMMIT");
        return out;
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    }),
    close: () => pool.end(),
  };
  return db;
}

// ---------- PGlite (embedded) ----------

export type PGliteLike = {
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  exec(sql: string): Promise<unknown>;
  transaction<T>(fn: (tx: { query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>; exec(sql: string): Promise<unknown> }) => Promise<T>): Promise<T>;
  close(): Promise<void>;
};

type Queryable = { query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>; exec(sql: string): Promise<unknown> };

/** The `Db` interface over a PGlite instance. */
export function pgliteDb(pg: PGliteLike): Db {
  const over = (q: Queryable, transaction: Db["transaction"]): Db => ({
    driver: "pglite",
    async query<T>(sql: string, params: unknown[] = []) {
      const r = await wrap(sql, q.query<T>(sql, params));
      return r.rows;
    },
    async exec(sql: string) {
      await wrap(sql, q.exec(sql));
    },
    transaction,
    close: async () => {},
  });

  const db = over(pg, (fn) =>
    pg.transaction(async (tx) => {
      const inner = over(tx, async (f) => f(inner));
      return fn(inner);
    }),
  );
  return { ...db, close: () => pg.close() };
}

/** This relay's engine on a data directory, created when absent. Refuses a directory another PostgreSQL major wrote, and to create one where an upgrade stopped midway. */
export async function createPglite(file: string): Promise<PGliteLike> {
  const memory = file === ":memory:";
  if (!memory) {
    const found = dataDirVersion(file);
    if (found !== undefined && found !== PG_MAJOR) throw new DbVersionError(file, found);
    const cut = interruptedUpgrade(file);
    if (cut) throw new DbVersionError(file, cut.from, PG_MAJOR, true);
    mkdirSync(dirname(file), { recursive: true });
  }
  const { PGlite } = await import("@electric-sql/pglite");
  const { vector } = await import("@electric-sql/pglite-pgvector");
  return (await PGlite.create({ dataDir: memory ? "memory://" : file, extensions: { vector } })) as unknown as PGliteLike;
}

async function openPglite(file: string): Promise<Db> {
  return pgliteDb(await createPglite(file));
}

// ---------- entry ----------

export async function openDb(opts: OpenDbOptions = {}): Promise<Db> {
  const url = opts.url ?? process.env.DATABASE_URL;
  if (url) return openPg(url);
  return openPglite(opts.file ?? DEFAULT_PGLITE_FILE);
}

// ---------- row normalisers (driver differences) ----------

/** int8/numeric arrive as strings from pg and (numeric) PGlite; aggregates always go through here. */
export const num = (v: unknown): number => (v === null || v === undefined ? 0 : typeof v === "number" ? v : Number(v));
/** timestamptz arrives as a Date from both drivers; the public row shapes use ISO strings. */
export const iso = (v: unknown): string | null => (v === null || v === undefined ? null : v instanceof Date ? v.toISOString() : String(v));
/** pgvector literal for a `$n::vector` parameter. */
export const vec = (v: number[]): string => `[${v.join(",")}]`;
