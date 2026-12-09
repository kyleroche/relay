// pg18-fixture.mjs: write a relay database as PGlite 0.5.17 (PostgreSQL 18) wrote it, for check-package.sh to carry
// across with `relay db upgrade`. Usage: node pg18-fixture.mjs <dir with the old engine installed> <data dir> <migrations dir>
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const [engine, dataDir, migrations] = process.argv.slice(2);
const load = (name) => import(pathToFileURL(join(engine, "node_modules", "@electric-sql", name, "dist", "index.js")).href);
const { PGlite } = await load("pglite");
const { vector } = await load("pglite-pgvector");
mkdirSync(dirname(dataDir), { recursive: true });
const pg = await PGlite.create({ dataDir, extensions: { vector } });

// relay's schema as its own migrations make it, with the version recorded the way packages/core/src/db/migrate.ts does
let version = 0;
for (const file of readdirSync(migrations).sort()) {
  const m = /^(\d{3,})_[\w-]+\.sql$/.exec(file);
  if (!m) continue;
  await pg.exec(readFileSync(join(migrations, file), "utf8"));
  version = Number(m[1]);
}
await pg.query("INSERT INTO meta (key, value) VALUES ('schema_version', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [JSON.stringify(version)]);
await pg.query("INSERT INTO projects (slug, repo) VALUES ('demo', 'acme/demo')");
await pg.query("INSERT INTO decisions (project, text, source) VALUES ('demo', 'kept across the upgrade', 'human')");
const [{ v }] = (await pg.query("SELECT current_setting('server_version') AS v")).rows;
await pg.close();
console.log(`wrote ${dataDir} with PostgreSQL ${v}, schema v${version}`);
