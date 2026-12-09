/**
 * `relay db upgrade`: carry the embedded database under `~/.harness` across a PostgreSQL major, which a new PGlite
 * release brings and which the engine cannot do by opening the directory (`packages/core/src/db/upgrade.ts`). Every
 * command that opens an older directory fails with a message that names this one.
 */
import { join, resolve } from "node:path";
import type { Command } from "commander";
import { loadConfig, PG_MAJOR, upgradeDataDir, type UpgradeResult } from "@relay/core";
import { log } from "./_common.ts";

/**
 * What the embedded database holds on a machine in site mode, where memory, the feed and tokens are the site's:
 * what the machine keeps for itself. `--fresh` and `relay doctor` say it, so nobody takes it for nothing.
 */
export const SITE_MODE_HOLDS = "relay link's file digests, the usage rows of this machine's own digests and step checks, and onboarded vendor guidance";

/** What the command prints when it is done: what it did, and where the old directory is. */
export function upgradeReport(r: UpgradeResult): string[] {
  if (r.action === "none") return [`nothing to upgrade: ${r.reason}`];
  const kept = `the old directory is kept at ${r.backup}; once relay works as before, delete it: rm -rf '${r.backup}'`;
  if (r.action === "finished") return [`finished the upgrade that had stopped before its last step: ${r.dir} is the PostgreSQL ${r.to} database it had built`, kept];
  if (r.action === "fresh") return [`set the PostgreSQL ${r.from} directory aside and made an empty PostgreSQL ${r.to} database at ${r.dir}, schema v${r.schema}`, `no longer in use, and still in the old directory: ${SITE_MODE_HOLDS}; relay link digests each repo's files again the next time it runs there`, kept];
  const filled = (r.tables ?? []).filter((t) => t.rows > 0);
  const rows = filled.reduce((n, t) => n + t.rows, 0);
  return [
    `upgraded ${r.dir} from PostgreSQL ${r.from} to ${r.to}: ${rows} row${rows === 1 ? "" : "s"} in ${filled.length} of ${r.tables?.length ?? 0} tables, each read back and compared, schema v${r.schema}`,
    ...(r.left?.length ? [`not carried over, because relay's schema has none of them (they are still in the old directory): ${r.left.join(", ")}`] : []),
    kept,
  ];
}

export function registerDb(program: Command): void {
  const db = program.command("db").description("The embedded database under ~/.harness (machines without DATABASE_URL)");

  db.command("upgrade")
    .option("--fresh", `site mode only: set the old directory aside and start an empty database instead of copying; needs no network, and leaves behind ${SITE_MODE_HOLDS}`)
    .option("--dir <path>", "a data directory other than relay's own (RELAY_PGLITE_FILE of a local web app)")
    .description(
      `Carry the embedded database from an older PostgreSQL to the one this relay runs (${PG_MAJOR}): fetch the engine that wrote it from the npm registry (checked against a pinned sha512, deleted afterwards), copy every row into a new directory, compare, swap, and keep the old directory beside it as a backup. No other process may have the database open`,
    )
    .action(async (o: { fresh?: boolean; dir?: string }) => {
      const cfg = loadConfig();
      const siteMode = !!cfg.site && !!cfg.siteToken;
      if (o.fresh && (o.dir || !siteMode)) {
        throw new Error(
          o.dir
            ? "--fresh starts an empty database and is for relay's own directory in site mode; a directory named with --dir is copied"
            : "--fresh starts an empty database, and without a site this one holds the machine's memory, feed, projects and tokens: run `relay db upgrade` to copy them across",
        );
      }
      const dir = o.dir ? resolve(o.dir) : cfg.dbFile;
      let r: UpgradeResult;
      try {
        r = await upgradeDataDir({ dir, mode: o.fresh ? "fresh" : "copy", cacheDir: join(cfg.home, "cache"), log });
      } catch (e) {
        // in site mode memory is the site's, so a machine that cannot reach the registry has a second way
        if (siteMode && !o.dir && !o.fresh && e instanceof Error && /npm registry/.test(e.message)) e.message += `\n       in site mode \`relay db upgrade --fresh\` goes on without the old engine: it sets the directory aside and starts an empty database, leaving behind ${SITE_MODE_HOLDS}`;
        throw e;
      }
      for (const line of upgradeReport(r)) console.log(line);
    });
}
