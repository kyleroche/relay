/**
 * `relay whoami`: who this machine is on the hosted relay it joined, as the site answers it. The exit code and the
 * `--json` line are the structured answer other commands read instead of `relay doctor`'s prose: the container tier
 * asks it inside `relay-work` to decide whether the worker there is joined (docs/WORKERS.md, "Isolation").
 */
import type { Command } from "commander";
import { checkSiteToken, siteCheckExitCode, type SiteTokenCheck } from "@relay/core";

/** The line a person reads; the fix is part of it when there is one to make. */
export function whoamiLine(c: SiteTokenCheck): string {
  if (c.state === "accepted") return `${c.name ?? "token"} at ${c.site}: ${c.detail}`;
  if (c.state === "refused") return `${c.site} refuses this machine's token${c.name ? ` ${c.name}` : ""}: ${c.detail}. Run relay setup --site ${c.site} to approve this machine again`;
  if (c.state === "unreachable") return `${c.site} gave no answer about the token: ${c.detail}`;
  return c.site ? `${c.detail}; run relay setup --site ${c.site}` : `${c.detail} (relay setup --site <url> joins a hosted relay)`;
}

export function registerWhoami(program: Command, check: () => Promise<SiteTokenCheck> = () => checkSiteToken()): void {
  program
    .command("whoami")
    .description("Ask the hosted relay this machine joined whether it accepts the machine's token, and as whom. Exits 0 when it does (or there is no site), 2 for a site without a token, 3 when the site refuses the token (revoked, or expired past its refresh), 4 when the site gave no answer")
    .option("--json", "one line of JSON: state (accepted | refused | unreachable | none), site, name, detail")
    .action(async (o: { json?: boolean }) => {
      const c = await check();
      console.log(o.json ? JSON.stringify(c) : whoamiLine(c));
      process.exitCode = siteCheckExitCode(c);
    });
}
