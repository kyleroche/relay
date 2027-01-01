import { defineDynamic, defineMcpClientConnection } from "eve/connections";
import { relayConnectionFor } from "../lib/relay-offer.ts";

/**
 * relay, reached the way any bot reaches it: the hosted site's MCP server with a bearer token. This is the lead's
 * only way to relay. Dynamic so that an unset RELAY_SITE or RELAY_TOKEN means no connection at all (the instructions
 * then say relay is not connected) instead of a connection to nowhere, and so that what it offers depends on who the
 * turn runs for (`relayConnectionFor` in `lib/relay-offer.ts`):
 *
 *   the owner, or the site's wake-up   the lead's whole tool list.
 *   a requester on a GitHub issue      two tools, and every call carries who asked and on which issue.
 *   anyone else                        no connection.
 *
 * It reads the environment and the turn's verified caller and nothing else, so there is no lookup to memoize.
 */
export default defineDynamic((ctx) => {
  const connection = relayConnectionFor(ctx.session.auth.current);
  return connection && defineMcpClientConnection(connection);
});
