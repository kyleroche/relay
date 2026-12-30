/**
 * What the lead's relay connection is for one turn, decided from the turn's verified caller and the environment. A
 * plain function, so a test can run all of it: `connections/relay.ts` only hands the result to eve.
 *
 * The rule is a list of callers that are known, and nothing for anyone else. A door added later (another chat, a
 * form) reaches no relay tool until its caller is named here, which is the point: a stranger's words must never
 * arrive at relay as the owner's.
 */
import { createHash } from "node:crypto";
import type { defineMcpClientConnection } from "eve/connections";
import type { SessionAuthContext } from "eve/context";
import { relayStatus } from "./relay-env.ts";
import { RELAY_TOOLS, REQUESTER_TOOLS } from "./relay-tools.ts";
import { askedOnGitHub, requesterOf, type Requester } from "./requester.ts";
import { WAKE_CALLER } from "./wake.ts";

/**
 * The callers that get the lead's whole tool list: whoever `channels/eve.ts` lets in (eve's `vercelOidc()`, which
 * stamps `oidc`, and `localDev()`, which stamps `local-dev`), and the site's signed wake-up.
 */
const OWNER_SIDE: ReadonlySet<string> = new Set(["oidc", "local-dev", WAKE_CALLER.authenticator]);

export interface RelayOffer {
  tools: readonly string[];
  /** Added to every call by code, over whatever the model sent under the same names. */
  provided: Record<string, string>;
  requester: Requester | undefined;
}

/**
 * The owner's side gets the lead's whole list. A person on a GitHub issue gets two tools, and every call of theirs
 * says who asked, on which issue, and the lane (`any`: whichever of the owner's code lanes is free, never a
 * requester's choice). relay holds a task that carries `requested_by` until a person releases it, and with it
 * `relay_task_get` answers only for that person's own requests. Anyone else gets nothing.
 */
export function relayOffer(caller: SessionAuthContext | null | undefined): RelayOffer | null {
  if (!caller) return null;
  if (askedOnGitHub(caller)) {
    const requester = requesterOf(caller);
    return requester ? { tools: REQUESTER_TOOLS, provided: { requested_by: requester.requester, issue: requester.issue, lane: "any" }, requester } : null;
  }
  return OWNER_SIDE.has(caller.authenticator) ? { tools: RELAY_TOOLS, provided: {}, requester: undefined } : null;
}

type ConnectionOptions = Parameters<typeof defineMcpClientConnection>[0];

/** The connection eve is given for a turn, or null: relay is not connected, or this caller reaches nothing on it. */
export function relayConnectionFor(caller: SessionAuthContext | null | undefined, env: NodeJS.ProcessEnv = process.env): ConnectionOptions | null {
  const relay = relayStatus(env);
  if (!relay.connected) return null;
  const offer = relayOffer(caller);
  if (!offer) return null;
  return {
    url: `${relay.site}/mcp`,
    // Written for the model as a routing contract: what to come here for, and what is not here.
    description: offer.requester
      ? "relay, the owner's task system for their coding agents. Here you can open the asker's request (relay_task_create) and read how a request of theirs stands (relay_task_get). " +
        "Not here: anything else. A request waits for the owner, who accepts it or closes it."
      : "relay, the owner's task system for their coding agents. Use it to open a task or a plan task (relay_task_create), " +
        "read how tasks stand (relay_task_get, relay_task_list), put a failed task back in the queue or send one in review back with a note " +
        "(relay_task_requeue, relay_task_request_changes), read the owner's standing decisions and preferences and a project's record " +
        "(relay_recall, relay_brief, relay_project, relay_get_project), " +
        "read the feed (relay_feed) and log your own actions (relay_event_log). " +
        "Not here: approving, releasing or closing a task, and recording a decision or a preference. Those are a person's.",
    // required on an authenticated dynamic connection: which relay this is, and never the token
    instanceKey: relay.site,
    auth: { principalType: "app", getToken: async () => ({ token: relay.token }) },
    // The server publishes more than a planner should hold. Only these reach the model.
    tools: { allow: [...offer.tools] },
    toolCall: {
      providedArguments: {
        // eve can run a tool call again when a step is interrupted and replayed, and a second relay_task_create would
        // open a second task. The key is the app's, never the model's: the same call always carries the same one.
        // It is added to every relay call; the tools that take no such argument drop it.
        idempotency_key: ({ session, callId }) => `lead:${createHash("sha256").update(`${session.id}:${callId}`).digest("hex").slice(0, 40)}`,
        // Who asked and where, from the verified webhook and never from the model.
        ...offer.provided,
      },
    },
  };
}
