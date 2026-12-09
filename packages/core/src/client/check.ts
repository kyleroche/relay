/**
 * What a hosted relay says about the token this machine holds, as data: the answer `relay whoami --json` prints and
 * the container tier reads from the Mac (docs/WORKERS.md, "Isolation"). A credentials file says only that a token was
 * stored once; whether the machine is joined is the site's to say. Pure: the asking is `checkSiteToken` (harness.ts).
 */

/**
 * `accepted`: the site answered and took the token (after a refresh, when one was due). `refused`: the site answered
 * and turned the token or its refresh down (revoked, or expired past its refresh), so only a new approval joins the
 * machine again. `unreachable`: the site gave no verdict (no network, a timeout, a server error), which is no reason
 * to ask a person for a new approval. `none`: the machine holds no site token.
 */
export const SITE_TOKEN_STATES = ["accepted", "refused", "unreachable", "none"] as const;
export type SiteTokenState = (typeof SITE_TOKEN_STATES)[number];

export interface SiteTokenCheck {
  state: SiteTokenState;
  /** The site the token is for; absent only when the machine has no site. */
  site?: string;
  /** The token's name as the site gave it (`oauth:relay-cli@mac-container`), or as stored when the site refused it. */
  name?: string;
  /** One line a person can read: what the site said, or why there is no answer. */
  detail: string;
}

/** The exit code of `relay whoami`: 0 accepted or no site at all, 2 a site without a token, 3 refused, 4 unreachable. */
export function siteCheckExitCode(c: SiteTokenCheck): number {
  if (c.state === "accepted") return 0;
  if (c.state === "refused") return 3;
  if (c.state === "unreachable") return 4;
  return c.site ? 2 : 0;
}

/**
 * The check from the output of `relay whoami --json`: the last line that is a JSON object with a known `state`.
 * Undefined when there is none (a relay from before the command existed, an exec that failed), which is not a
 * verdict on the token.
 */
export function parseSiteTokenCheck(text: string): SiteTokenCheck | undefined {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line.startsWith("{")) continue;
    try {
      const j = JSON.parse(line) as Record<string, unknown>;
      if (!(SITE_TOKEN_STATES as readonly unknown[]).includes(j.state)) continue;
      return {
        state: j.state as SiteTokenState,
        ...(typeof j.site === "string" && j.site ? { site: j.site } : {}),
        ...(typeof j.name === "string" && j.name ? { name: j.name } : {}),
        detail: typeof j.detail === "string" ? j.detail : "",
      };
    } catch {
      // not JSON: some other line that starts with a brace
    }
  }
  return undefined;
}
