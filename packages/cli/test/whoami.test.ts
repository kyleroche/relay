/**
 * `relay whoami`: the site's own answer about this machine's token, as an exit code and one JSON line. The container
 * tier reads it inside `relay-work` to decide whether the worker there is joined (test/work.test.ts).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { parseSiteTokenCheck, type SiteTokenCheck } from "@relay/core";
import { registerWhoami, whoamiLine } from "../src/commands/whoami.ts";

const SITE = "https://relay.example.com";
const CHECKS: Record<string, SiteTokenCheck> = {
  accepted: { state: "accepted", site: SITE, name: "oauth:relay-cli@mac", detail: "feed:read, memory:read; expires 2026-11-16T22:10:02.000Z" },
  refused: { state: "refused", site: SITE, name: "oauth:relay-cli@mac", detail: "the refresh was refused (invalid_grant: The refresh token was revoked.)" },
  unreachable: { state: "unreachable", site: SITE, name: "oauth:relay-cli@mac", detail: "fetch failed" },
  tokenless: { state: "none", site: SITE, detail: `${SITE} is configured without a token` },
  local: { state: "none", detail: "no site: relay on this machine uses its own database" },
};

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

async function whoami(check: SiteTokenCheck, ...args: string[]): Promise<{ printed: string; code: typeof process.exitCode }> {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const p = new Command().exitOverride();
  registerWhoami(p, async () => check);
  await p.parseAsync(["node", "relay", "whoami", ...args]);
  const printed = out.mock.calls.map((c) => String(c[0])).join("\n");
  const code = process.exitCode;
  out.mockRestore();
  process.exitCode = undefined;
  return { printed, code };
}

describe("relay whoami", () => {
  it("exits 0 when the site accepts the token or there is no site, 2 for a site without a token, 3 when the site refuses it, 4 when the site gave no answer", async () => {
    expect((await whoami(CHECKS.accepted!)).code).toBe(0);
    expect((await whoami(CHECKS.local!)).code).toBe(0);
    expect((await whoami(CHECKS.tokenless!)).code).toBe(2);
    expect((await whoami(CHECKS.refused!)).code).toBe(3);
    expect((await whoami(CHECKS.unreachable!)).code).toBe(4);
  });
  it("--json prints one line that reads back as the same check", async () => {
    for (const c of Object.values(CHECKS)) {
      const r = await whoami(c, "--json");
      expect(r.printed.split("\n").length).toBe(1);
      expect(parseSiteTokenCheck(r.printed)).toEqual(c);
    }
  });
  it("says in words who the machine is, and how to join again when the site refuses the token", () => {
    expect(whoamiLine(CHECKS.accepted!)).toBe("oauth:relay-cli@mac at https://relay.example.com: feed:read, memory:read; expires 2026-11-16T22:10:02.000Z");
    expect(whoamiLine(CHECKS.refused!)).toBe("https://relay.example.com refuses this machine's token oauth:relay-cli@mac: the refresh was refused (invalid_grant: The refresh token was revoked.). Run relay setup --site https://relay.example.com to approve this machine again");
    expect(whoamiLine(CHECKS.unreachable!)).toBe("https://relay.example.com gave no answer about the token: fetch failed");
    expect(whoamiLine(CHECKS.tokenless!)).toBe("https://relay.example.com is configured without a token; run relay setup --site https://relay.example.com");
    expect(whoamiLine(CHECKS.local!)).toBe("no site: relay on this machine uses its own database (relay setup --site <url> joins a hosted relay)");
  });
});
