import { defaultGitHubAuth, githubChannel, type GitHubInboundContext } from "eve/channels/github";
import { admitsAsk, issueContext } from "../lib/requester.ts";

const text = (v: unknown): string => (typeof v === "string" ? v : "");

/** The issue a comment was made on, read with the App's own installation token. A read that fails leaves the comment to speak for itself. */
async function issueOf(ctx: GitHubInboundContext): Promise<string[]> {
  const number = ctx.conversation.issueNumber;
  if (number === null) return [];
  try {
    const { body: issue } = await ctx.github.request<{ title?: unknown; body?: unknown; user?: { login?: unknown } }>({ method: "GET", path: `/repos/${ctx.repository.fullName}/issues/${number}` });
    return [issueContext({ number, title: text(issue?.title), body: text(issue?.body), author: text(issue?.user?.login) || undefined })];
  } catch (e) {
    console.warn(`[lead] github: could not read ${ctx.repository.fullName}#${number}: ${e instanceof Error ? e.message : String(e)}`);
    return [];
  }
}

/**
 * The door for other people: a GitHub App of the lead's own, installed on the repositories relay works in. Someone
 * with a standing in the repository writes `@<the app's slug>` (`GITHUB_APP_SLUG`, which eve reads too) on an issue,
 * in its text or in a comment, and the lead answers in that issue. One session per issue.
 *
 * GitHub signs every delivery and eve checks the signature (`GITHUB_WEBHOOK_SECRET`) before any hook here runs, so the
 * sender and their association with the repository are GitHub's word. A turn runs as that person
 * (`defaultGitHubAuth`), which is what makes it a requester's turn: the relay connection then offers two tools and
 * tells relay who asked and on which issue (`connections/relay.ts`), and relay opens the task held until the owner
 * accepts it. Pull requests and review threads are not answered: a request is made on an issue.
 */
export default githubChannel({
  // Two comments are two asks from possibly two people. The second waits its turn and runs as its own author.
  turnPolicy: "queue",
  async onComment(ctx, comment) {
    const ask = { kind: ctx.conversation.kind, association: comment.raw.author_association, senderType: ctx.sender.type, text: comment.body };
    return admitsAsk(ask) ? { auth: defaultGitHubAuth(ctx), context: await issueOf(ctx) } : null;
  },
  onIssue(ctx, issue) {
    const body = text(issue.raw.body);
    const ask = { kind: ctx.conversation.kind, association: issue.raw.author_association, senderType: ctx.sender.type, text: body };
    // only a new issue: an edit, a label or a reopening of one that names the lead is not a second ask
    return issue.action === "opened" && admitsAsk(ask) ? { auth: defaultGitHubAuth(ctx), context: [issueContext({ number: issue.issueNumber, title: text(issue.raw.title), body, author: ctx.sender.login })] } : null;
  },
  events: {
    // eve's own handler also clones the repository into a sandbox. The lead has no sandbox and reads no code, so
    // this one only shows the asker that their comment was seen.
    async "turn.started"(_event, ctx) {
      await ctx.channel.thread.react("eyes").catch(() => undefined);
    },
  },
});
