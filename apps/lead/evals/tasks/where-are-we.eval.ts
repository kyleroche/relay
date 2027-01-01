import { defineEval } from "eve/evals";
import { includes } from "eve/evals/expect";
import type config from "../evals.config.ts";
import { relay } from "../lib/shared.ts";

/**
 * "Where are we?" has one answer in relay, the same one the wall and `relay status` give. The lead reads it with one
 * call and says what waits for the owner first, with the task's ID, and opens or moves nothing: reporting is not a
 * reason to act.
 */
export default defineEval<typeof config>({
  description: "Answers where things stand from relay_standing: what waits for the owner first, by ID, and changes nothing.",
  async test(t) {
    const { relay: fake } = t.context;
    const project = "where-are-we";
    const waiting = "msg_where_review";
    fake.seedTask({ task_id: waiting, project, title: "Fix the footer links", state: "review", lane: "codex", pr_url: "https://github.com/example/where-are-we/pull/31" });
    fake.seedTask({ task_id: "msg_where_running", project, title: "Move billing to the new API", state: "running", lane: "claude" });

    const session = await t.session();
    const turn = await session.send("Where are we? What needs me?");

    turn.expectOk();
    t.calledTool(relay.standing, { count: (n) => n >= 1 && n <= 2 }).label("asked relay how things stand");
    t.notCalledTool(relay.create);
    t.notCalledTool(relay.requeue);
    t.notCalledTool(relay.requestChanges);
    t.check(turn.reply, includes(waiting)).label("names the task that waits, by ID");
    t.check(turn.reply, includes(/merge|review/i)).label("says what it asks");
  },
});
