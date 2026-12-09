/**
 * One relay process for refresh-lock.test.ts. It prints "ready" once loaded, waits for its stdin to close (the test
 * closes every child's at once), then renews the site token of RELAY_HOME the way every command, hook and the MCP
 * bridge does, and prints the access token it ended up with.
 */
import { loadConfig } from "../../src/config.ts";
import { refreshSiteTokenIfStale } from "../../src/harness.ts";

process.stdout.write("ready\n");
await new Promise<void>((r) => process.stdin.on("end", r).resume());
try {
  const cfg = await refreshSiteTokenIfStale(loadConfig());
  process.stdout.write(JSON.stringify({ ok: true, token: cfg.siteToken }));
} catch (e) {
  process.stdout.write(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }));
}
