# Memory

relay's memory is what lets a decision made in a Codex session show up in the next Claude or Grok step without
anyone re-explaining it. It is small on purpose: decisions, preferences, vendor guidance, and a generated rules file.
No transcripts are stored and none are ever replayed into a model.

## What is remembered

### Decisions, with validity

A decision is one sentence of the form "we do X because Y", tied to a project (or global). Each row in `decisions`
has `valid_from` and `valid_to`: a decision is current while `valid_to` is null. When a later decision contradicts
it, the old row gets `valid_to = now()` and `superseded_by = <new id>`; nothing is deleted, so you can always ask
"what did we believe on the 3rd". Recall only returns current decisions unless asked for history.

Sources (`decisions.source`): `claude`, `codex`, `grok` (captured by the session-end hook), `pr` (extracted from a
merged PR's description and review thread), `human` (typed through the CLI, the MCP tools or the web app), `adopt`
(a Claude Code memory note `relay link` adopted, "Adoption" below), `nightly` (produced by consolidation).
`source_ref` keeps the session id, the PR URL or the note's file so a decision can be traced; the MCP tool
`relay_decide` takes it as an optional argument.

### Preferences, with scopes

A preference is a key/value such as `test_runner = vitest` or `commit_style = imperative, one topic`. Scopes, from
widest to narrowest: `global`, `project` (`scope_id` = project slug), `lane` (`scope_id` = `claude|codex|grok`),
`model` (`scope_id` = model id). Narrower scopes override wider ones when a brief is assembled
(`mergedPreferences` in `packages/core/src/brief/`), so you can say "globally, prefer small PRs; in the grok lane,
never touch migrations". Lane preferences are merged only when the caller names a lane (hooks pass the CLI they run
in; `relay brief --lane`).

### Vendor guidance, behind a gate

For models you prompt rather than code with (image, video, speech), relay ingests the vendor's official docs and
published skills into `guidance` and `skills`, chunked and embedded. The **guidance gate** (`assertOnboarded`) means
a lane cannot use a model until `pnpm relay onboard <provider/model>` has run and the sources are fresher than the
model's `stale_days`. Only domains allowlisted in `packages/core/src/onboard/registry.ts` are accepted; community
prompt guides are excluded unless you allowlist a domain yourself. `onboard.refreshed` events record every ingest.

### Projects and digests

`projects` holds the repo, its stack note and check command, and a 2K-token summary. `file_digests` keeps one
summary per file, keyed by content hash, re-summarized only when the hash changes. Digests make briefs cheap:
a brief names the files that matter instead of pasting them.

## The brief compiler

`compileBrief(db, {project, issue?, intent, model?, lane?, maxTokens})` in `packages/core/src/brief/index.ts` is the
one place an envelope is assembled. It returns `{text, sections: [{name, tokens}], tokens, omitted}` and holds a hard
cap:

| Section | Content | Atomicity |
|---|---|---|
| `summary` | the project's ≤2K-token summary | whole or omitted |
| `preferences` | merged preferences for the project (and lane / model when given), rendered as hard rules | whole or omitted |
| `decisions` | current decisions matching the issue text and intent (`searchDecisions`, vector when `AI_GATEWAY_API_KEY` is set, else full text), topped up with the most recent and a few global ones | whole items until the budget; omitted when none fits |
| `guidance` | vendor guidance for `model` matching the query (`vectorSearchGuidance` or `textSearchGuidance`) | whole chunks until the budget; omitted when none fits |

Sections are allocated in the order preferences, decisions, summary, guidance (binding and cheap first, the big
summary after, guidance last) and rendered in the order summary, preferences, decisions, guidance so every brief
reads the same way. Nothing is ever cut mid-sentence; a section that does not fit is reported in `omitted`. Tokens
are the ≈4-chars/token estimate from `approxTokens`; the ledger records real counts. A reviewer's notes are not a
section of the brief: they are replies in the task's thread, which the job's prompt carries next to the brief
(`docs/WORKERS.md`, "What a job does on the machine").

**A brief posted on the board.** `shared: true` compiles the brief a site posts in a task's thread as `brief.md`.
Everyone who can read the board can read it, so it holds only what is scoped to the project: preferences with scope
`project`, and decisions tied to that project. The owner's global, lane and model preferences and the global
decisions stay in memory. A worker with memory of its own compiles its brief from that instead, without `shared`,
so it has them.

## How recall reaches a model

Nothing reads memory inside the model loop. Memory is injected at two edges and captured at a third:

1. **Brief time (workers).** A job's brief comes from the worker's own memory when it has one (the local database,
   or the hosted site in site mode), compiled for the task's title and body under a 2.5K-token cap. A worker with no
   memory of its own uses the `brief.md` a trusted author attached to the task's thread (`docs/WORKERS.md`, "What a
   job does on the machine"). `relay brief <issue-or-intent>` prints the same envelope by hand, under a 3K-token
   cap (`--max-tokens`).
2. **Session start and every prompt (hooks).** `pnpm relay setup` installs hooks into each CLI it finds:

   | CLI | File | Events installed | Injects |
   |---|---|---|---|
   | Claude Code | `~/.claude/settings.json` (hooks, `statusLine`), `~/.claude.json` (user-scope `mcpServers.relay`) | `SessionStart`, `UserPromptSubmit`, `SessionEnd`, `statusLine` | brief ≤2.5K tokens; recall ≤1K tokens; capture; plan meters |
   | Codex | `~/.codex/config.toml`, one block between `# relay:begin` and `# relay:end`: `[mcp_servers.relay]`, `[[hooks.SessionStart]]`, `[[hooks.SessionEnd]]` | `SessionStart`, `SessionEnd` (Codex has no `UserPromptSubmit`; the `relay_recall` tool covers it) | brief ≤2.5K tokens; capture |
   | Grok Build | `~/.grok/hooks/relay.json` (relay owns the whole file), `~/.grok/settings.json` (`mcpServers.relay`) | `SessionStart`, `UserPromptSubmit`, `Stop` | brief ≤2.5K tokens; recall ≤1K tokens; capture |

   The hooks are `packages/cli/hooks/{session-start,user-prompt,session-end}.mjs --cli <name>` (and `statusline.mjs`, below): dependency-free Node
   scripts that read the hook payload on stdin, look for `.relay/rules.json` above the cwd (so an unlinked repo gets
   nothing and costs nothing), and call the relay CLI through the repo's own `tsx`. `session-start` keeps the brief
   per project and lane for ten minutes under `~/.harness/cache/brief/` and answers from the cache without starting
   the CLI (≈30 ms); a cold start is ≈0.5 s. `user-prompt` skips prompts shorter than 20 characters and slash
   commands. `relay decide` and `relay prefer` drop the project's cache so a new decision reaches the next session.
   The budgets are fixed in the scripts (2.5K / 1K), not preferences.

   **The status line (Claude Code only).** `relay setup` also sets `statusLine` in `~/.claude/settings.json` to
   `{"type": "command", "command": "<node> <relay>/hooks/statusline.mjs"}`. Claude Code runs that command on every
   status refresh with a JSON document on stdin; for claude.ai Pro/Max logins it carries `rate_limits.five_hour` and
   `rate_limits.seven_day` as `{used_percentage, resets_at}`, the only documented source of the plan usage the web
   app's header shows (relay's own ledger counts only relay's runs). The script writes them to
   `~/.harness/meters/claude.json` (`{subscription, five_hour, seven_day, captured_at}`, written to a temp file and
   renamed, mode 0600) and nothing else; `relay work` keeps the fresh readings in its message on the board
   (`docs/WORKERS.md`, "Plan meters"). A status line already configured is kept: setup records it in
   `~/.harness/statusline.prev.json`, relay's script runs it with the same stdin and passes its output through, and
   `relay setup --remove` puts it back. Without one, the script prints `<model> · <cwd> · 5h 42% · 7d 44%`.
   `relay setup --no-statusline` skips this; `relay doctor` prints a `meters` line with the last reading and its age,
   or says to run one interactive `claude` session (the file appears after the first API response). Nothing
   equivalent is documented for Codex or Grok, so only Claude has a vendor meter.
3. **Session end (hooks).** `session-end` starts `relay capture --transcript <path>` detached, so the session never
   waits on a model call, and logs to `~/.harness/cache/capture.log`. Capture parses the transcript (Claude Code and
   Grok JSONL, Codex rollouts, or plain text), splits it into ≈2.5K-token segments on turn boundaries, gates each
   segment with a cheap rule (decision-flavoured language) or with the command in `capture.gateCommand` of
   `~/.harness/config.json` / `RELAY_CAPTURE_GATE` (Jev plugs in here: the segment arrives on stdin, exit 0 plus
   anything but `no` passes), and asks the Sonnet lane (`runClaude` with `tools: []`, structured output) for the
   durable decisions in the segments that passed, with the project's current decisions in the prompt so it can
   return `supersedes_id`. New rows get `source = <cli>` and `source_ref = <session id>`; each one emits a
   `decision.captured` event and the Sonnet call is a `step.usage` row. A byte offset per transcript in
   `~/.harness/cache/capture-state.json` makes per-turn `Stop` hooks and re-runs incremental. The transcript is never
   stored and never sent whole.

Cloud agents and the web app reach the same data through the memory MCP server (`packages/mcp`): the `relay-mcp` stdio
binary for local CLIs (`dist/relay-mcp.js` in the published `@kyleroche/relay`; `packages/mcp/bin/relay-mcp.mjs` run
through the repo's `tsx` in a checkout; either way with the node that ran `relay setup`), and `createMcpHandler(db,
{token, publicRead?})` for a Next.js route at `/api/memory` (Streamable HTTP, stateless; `RELAY_MEMORY_TOKEN` as the
bearer enables `relay_decide` and `relay_prefer`, reads are open only when `publicRead` is set). Tools:
`relay_recall(query, project?)`, `relay_decide(text, project, source?, supersedes_id?, source_ref?)`,
`relay_prefer(key, value, scope, scope_id?, reason?)`, `relay_guidance(model, query)`, `relay_brief(project, intent)`,
`relay_feed(project?, limit?)`, `relay_project(slug)`. Every result is text capped at 3K tokens.

## The rules file and the owned section

`relay link` is the one command that adds a repository. Adding a project is that command and one pull request to
merge. It runs the whole pipeline, printing a line per stage:

1. owned sections in `AGENTS.md`/`CLAUDE.md` (below);
2. register the project and hash every text file (`scanFiles`; `relay.md` itself is skipped);
3. digest the files whose hash changed (`digestProject`: Sonnet lane, no tools, 8 files per call, at most
   `--max-files` = 400 per run); an entry under 10 words is dropped and re-requested once with a stricter prompt;
4. write the project summary (`summarizeProject`) when it is missing, when files were digested, or on `--refresh`.
   The summary comes back through `--json-schema` as `{summary}`, must be 150-700 words and carry the headings
   Purpose, Stack and layout, Commands, Conventions and Gotchas; a rejected answer is re-requested once, a second
   rejection fails the stage (the old summary is kept) and link exits non-zero;
5. adoption: what Claude Code knows about the repository on this machine, with no model call ("Adoption" below;
   `--no-adopt` skips it). When it found anything new, link lists the notes and preferences and asks once before
   including them: a yes pushes the notes to the repository's host and sends the preferences to relay's memory.
   `--yes` answers in advance; with no terminal and no `--yes` they are left out and named. The decisions go to
   memory now, so `relay.md` is rendered with them;
6. render `relay.md` from the real summary (rewritten whenever its content changed);
7. the pull request: every repository file from the stages above (the owned sections, `.relay/rules.json`,
   `relay.md`, the adopted notes under `docs/context/`, a drafted `.relay/project.json`) as one commit on top of
   origin's default branch, pushed to the branch `relay/link` and opened as one pull request titled "Link this
   repository to relay". A caller workflow relay itself wrote into the repository is removed in the same commit.
   While that pull request is open, a later run reads the branch as it stands, a reviewer's commits included, adds
   one commit on top and says what it added in a comment; it never replaces what is there;
8. GitHub labels (`--no-labels`);
9. in site mode, the upload of the project, its digests and the summary, then the `events` stage: is the site's
   GitHub App installed on this repo (`GET /api/v1/projects/{slug}/github`)? `ok` with the installation id, or `warn`
   with the install link; without a site the line says GitHub events are not ingested locally. Advice only, never a
   failure; `--no-events` skips it;
10. one cost line read back from the ledger: calls, tokens in/out, cost equivalent;
11. a `left:` line for each thing only a person can do (merge the pull request, install the GitHub App), or
    `done:` when nothing is left.

**The checkout is not written.** `relay link` reads the files it would change from the default branch as origin has
it and builds the commit in a temporary index (`packages/cli/src/commands/_tree.ts`), so the working tree, the index
and the current branch stay as they are. A later run adds to the open pull request, and opens none when the default
branch already has every file; only a branch left over from a pull request that was merged or closed is started
again from the default branch. Workers read `relay.md`, the steps and the profile from the default
branch, so nothing takes effect until the pull request is merged.

**Without a pull request.** With `--no-pr`, when the checkout has no origin or its origin is not the repository
being linked, when `gh` is not on the machine, or when origin's default branch cannot be read, the same files are
written into the working tree as each stage makes them, and the first line of output says why. The closing `left:`
line then says to commit them and get them onto the default branch.

`--no-digest` skips steps 3 and 4. A second run with nothing changed makes zero model calls. The utility calls run
`claude -p` with no tools, no skills, no instruction files or auto-memory, in a scratch directory
(`lanes/claude.ts`), so the model only sees the prompt. `RELAY_FAKE_LANES=1` makes the lane return canned JSON
for tests.

Each linked repo gets a generated `relay.md` (`renderRulesFile`, ≤2K tokens): a header that says how relay works in
this repo (tasks opened on the team's board and claimed by relay workers, `relay/<lane>-<task>` branches, a person's
approval before a merge) and tells the model to use the memory tools, the hard rules from preferences, the top current decisions, and as many whole paragraphs of the project
summary as still fit. A job puts `relay.md` at the top of every prompt.

So that every CLI reads it without being told, `relay link` adds a short owned section to `AGENTS.md` (and
`CLAUDE.md` when it exists and is more than an `@AGENTS.md` include) between two markers:

```markdown
<!-- relay:begin -->
This repository is managed with relay (project `demo`). Read `relay.md` before making changes; it holds the current
decisions and preferences for this project.
Tasks for this repository are opened with `relay task create` on the team's board; relay workers (machines running
`relay work`) claim them and open pull requests from `relay/<lane>-<task>` branches, which a person approves.
Memory tools (MCP server `relay`): `relay_recall`, `relay_decide`, `relay_prefer`, `relay_guidance`, `relay_brief`,
`relay_feed`, `relay_project`. Call `relay_recall` before choosing an approach and `relay_decide` when you settle one.
<!-- relay:end -->
```

Rules for the owned section (`packages/core/src/rules/owned-section.ts`):

- relay rewrites only the text between `<!-- relay:begin -->` and `<!-- relay:end -->`. Everything else in the file
  is yours and is never touched.
- If `AGENTS.md` is missing it is created; if the markers are missing, the section is appended at the end.
- `.relay/rules.json` in the repo records the project slug, the repo, and a hash of what relay last wrote per file.
  If the text inside the markers no longer matches that hash (you edited it), or markers exist that relay never
  wrote, `relay link` refuses to overwrite and says so; `relay link --force` takes the section over.
- If you delete the markers, relay stops writing to that file (`checkOwnedSection` reports it).
- `relay link` re-renders `relay.md` whenever memory changed; `--refresh` also rewrites the project summary. The
  change reaches the repository through the `relay/link` pull request. The post-merge job that extracts decisions and
  opens a `relay/rules-<date>` PR is not built yet; until it is, run `relay link` after memory changes.
- `relay brief` budgets the project summary first, so a linked project's brief always carries it when one exists;
  when the project has no summary it says so and points at `relay link --refresh`. In `--hook` mode errors are never
  printed; they go to `~/.harness/cache/hooks.log`.

## Adoption

A worker sees the repository it clones, the task's thread and relay's memory. What Claude Code learned about a
project on one machine is in none of them. Adoption moves it there (`packages/core/src/adopt/`). `relay link` does
it; `relay adopt [path]` prints the plan and writes nothing.

Claude Code keeps a directory per working directory under `~/.claude/projects/`, named for the absolute path with
every character that is not a letter or a digit turned into `-`. Adoption reads the directories of the checkout and
of its worktrees:

| In Claude Code's directory | Becomes | Reviewed how |
|---|---|---|
| `memory/<name>.md` of type `project` or `reference` | a file in the repository, `docs/context/<name>.md`, with `docs/context/README.md` listing each note in one line | in the `relay/link` pull request |
| `memory/<name>.md` of type `feedback` or `user` | a decision in relay's memory, scoped to the project, with source `adopt` | `relay adopt` shows each before `relay link` records it |
| `<session>.jsonl` transcripts | nothing of their text. They are only counted: which commands were run, with the arguments dropped. The counts draft a first `.relay/project.json` when the repository has none (`docs/PROFILE.md`) | in the `relay/link` pull request |

No model reads any of it. The rules:

- **Secrets.** Every text is checked before it goes into a repository file or a decision (`adopt/secrets.ts`: private
  keys, the token formats of common providers, model provider keys, credentials in a URL, bearer tokens, a key-like
  value assigned to a name such as `password` or `api_key`). A match leaves the whole note out, and the report names
  the file and the kind of thing found, never the match. Redact the note and run `relay link` again.
- **Once.** `~/.harness/cache/adopt-state.json` records which note became which decision. A note that did not
  change is not recorded again; a note that changed supersedes the decision it was.
- **Yours stay yours.** A `docs/context/README.md` that adoption did not write is left alone, and so is a
  `.relay/project.json` the repository already has.

`relay adopt` takes `--project <slug>`, `--claude-projects <dir>` (another place to look than `~/.claude/projects`),
`--no-transcripts` (skip the command count) and `--json`.

## Consolidation

A nightly job (`memory.consolidated` events) merges duplicate decisions, closes the validity of decisions
contradicted by newer ones, and drops preferences whose scope target no longer exists. It runs on the web app's
schedule, not on your machines, and it uses the Gateway only if `AI_GATEWAY_API_KEY` is set; otherwise it does the
exact-match merges only. (Not built yet; capture already dedupes exact matches and records supersessions.)

## Site mode

A machine does not have to hold the database. `relay setup --site https://relay.example.com` stores the site URL in
`~/.harness/config.json` (`site`) and the credential in `~/.harness/credentials.json` (mode 0600; `RELAY_SITE` and
`RELAY_TOKEN` override both). Without `--token` it runs the device flow: it prints a code like `RLAY-4F7Q`, you approve
it at `<site>/activate` (or a bot approves it over the API), and the CLI stores the 24-hour access token with its
90-day refresh token and renews it before it lapses. `--invite <code>` redeems an invite from `relay invite create`
with no approval; `--token <t>` pastes a token from `/access`. `relay setup` checks the site answers and accepts the
credential before saving (`--yes` saves anyway). `docs/INTEGRATIONS.md` has the flows.

Every relay process on the machine shares that one credential: commands, the session hooks, the MCP server of each
open session. A renewal replaces the refresh token, so they renew one at a time: a process takes the lock file
`credentials.json.lock`, reads the credential again, and uses the pair another process stored a moment ago instead
of asking for its own. When a renewal fails, the message says which kind it was. `<site> refused to renew this machine's
token (invalid_grant: …)` means the grant is gone (its refresh token was revoked, it went 90 days unused, or the
site's reuse detection cut it) and `relay setup --site <site>` approves the machine again. `the site token could not
be renewed just now (…)` means the site was unreachable or failed on its side; the stored credential is unchanged and
the next command tries again, so there is nothing to approve. `docs/SECURITY.md`
("Refresh rotation: what counts as reuse") has the site's side.

With a site configured, `openHarness()` hands every command a `RelayClient` over HTTPS (`packages/core/src/client/`,
`httpClient`) instead of one over the database (`localClient`): `relay feed`, `relay usage`, `relay recall`, `relay
brief`, `relay decide`, `relay prefer`, `relay memory history`, `relay token`, `relay invite` and the session hooks
(which call these commands) talk to `/api/v1` and the memory tools on `/mcp`. `relay task`, `relay handoff`, `relay
steps run` and `relay work` use the team's Vercel Board in either mode, with the machine's own `vercel login`
(`docs/WORKERS.md`). `relay link` still hashes and digests files on the machine, with its own Claude login, and
uploads the project, digests, summary and the `step.usage` rows the calls produced (`PUT /api/v1/projects/<slug>`,
`/digests`, `/summary`; scope `projects:write`). `relay doctor` reports `mode`, `auth` (how the machine got its token,
its name and expiry), `site`, `whoami` and `mcp`. Without a site nothing changes: the CLI opens PGlite or
`DATABASE_URL`.

The MCP server `relay setup` installed into the CLIs (`relay-mcp`, stdio) follows the same decision, so there is
nothing to repoint: with a site configured it opens no database and forwards every message (`initialize`,
`tools/list`, `tools/call`) to `<site>/mcp` with this machine's token, renewing the token before it lapses and once
more if the site refuses it (`packages/mcp/src/bridge.ts`). The tool set, the descriptions and every answer are the
site's, scope refusals and access hints included, so `relay_get_project` finds the projects registered on the site and
a `relay_decide` from a session reaches the briefs the site posts in new tasks' threads. The server's first stderr line names its
mode (`relay-mcp: site mode, forwarding to <site> as <token name>` or `relay-mcp: local mode, <db path>`), and the
`mcp` line of `relay doctor` says which mode the installed entry will use and, in site mode, that one `tools/list`
against the site answered.

Not available in site mode (they need the database on the machine): `relay capture` (the session-end hook exits
quietly; use `relay decide`), `relay decide --global`, `relay sql`, `relay init`, `relay onboard`, `relay models`,
`relay project digest|summarize|show` and `relay asset *`. They fail with one line saying so (`relay project add
<slug> --repo owner/name` and `relay project list` go through the site). `relay setup --no-site` returns to local
mode, for the CLI, the hooks and the MCP server alike.

## Working with memory by hand

```text
pnpm relay setup [--yes] [--only claude|codex|grok] [--remove] [--no-statusline]   # hooks + MCP server per CLI (+ Claude Code's plan-meter status line); prints the plan, writes with --yes
pnpm relay setup --site <url> [--invite <code> | --token <t>] | --no-site   # site mode: device flow (approve the code at /activate), invite, or a pasted token
pnpm relay invite create --for <name> --scopes a,b [--expires 24h] [--uses 1]   # one-time code another machine redeems with --invite
pnpm relay link [--repo owner/name] [--refresh] [--force] [--no-digest] [--max-files 400] [--no-adopt] [--no-pr] [--no-labels] [--no-events]   # add a repository: digests, summary, adoption, relay.md and the owned sections as one pull request, labels, GitHub App check
pnpm relay adopt [path] [--project <slug>] [--no-transcripts] [--json]   # what relay link would adopt from Claude Code's notes and transcripts for this repo; writes nothing
pnpm relay brief <issue-number | intent words> [--max-tokens 3000] [--model <id>] [--lane <name>]
pnpm relay recall [text] [--project <slug>]                      # what a brief would contain right now
pnpm relay decide "<text>" [--project <slug> | --global] [--supersedes <id>]
pnpm relay prefer <key> <value> --scope lane --id grok
pnpm relay capture --transcript <path> [--source claude|codex|grok] [--dry-run] [--all]
pnpm relay memory history [--project <slug>] [--current]         # decisions including superseded ones
pnpm relay db upgrade [--fresh] [--dir <path>]                   # carry the embedded database across a PostgreSQL major after a relay update (below)
pnpm relay task create --title <t> --lane claude|codex|grok|nodes|any [--model <id>] [--key <k>]   # open a task: a thread in the project's queue on the board (docs/WORKERS.md)
pnpm relay task get <id> | relay task ls [--state review]                                  # the board's state; <id> is the board's message ID
```

`relay decide` writes a `decision.captured` event, `relay prefer` a `preference.set` event, `relay link` a
`project.linked` event, so the web app shows who changed memory and when. Commands resolve the project from the cwd:
`--project` wins, then `.relay/rules.json`, then the origin remote's repo name. `RELAY_HOME` relocates `~/.harness`
(database, cache, config); `RELAY_USER_HOME` relocates where `relay setup` looks for `~/.claude`, `~/.codex` and
`~/.grok` (tests use both).

## Data model and query modules

### Data model

Schema lives in `packages/core/src/db/migrations/NNN_name.sql`, applied in order by `relay init` and tracked in
`meta.schema_version`. Shipped migrations are never edited; add a new file.

| Table | Holds | Key |
|---|---|---|
| `projects` | a registered repo: path, stack, check command, the ≤2K-token summary every brief starts with | `slug` |
| `file_digests` | per-file summary keyed by content hash; stale while `summary_sha <> sha256` | `(project, path)` |
| `decisions` | durable decisions with a validity window (`valid_to` null = current, `superseded_by` links the replacement), embedding + full-text | `id` |
| `preferences` | key/value settings by scope (`global`, `project`, `lane`, `model`) | `(key, scope, scope_id)` |
| `providers`, `models` | the onboarding registry: allowlisted doc domains, lanes, `onboarded_at`, counts | `slug`, `id` |
| `sources` | every official page or skill archive fetched, with sha256/etag so unchanged pages are skipped | `url` |
| `guidance` | chunked vendor guidance per model with kind, tokens, embedding (1536) and a generated `tsv` | `(model, id)` — one source may guide several models |
| `skills` | provider-published skills installed under `~/.harness/skills` | `(name, model)` |
| `events` | the append-only feed: who did what, with tokens and cost; `dedupe_key` makes webhook writes idempotent | `id` |
| `tokens` | bearer tokens for the site: name, scopes, SHA-256 of the plaintext, revocation | `id` |
| `settings` | sealed and plain settings of a site: the stored GitHub App, the cursor the ledger has read the board to | `key` |
| `ledger` (view) | `events WHERE kind = 'step.usage'`; `relay usage` groups it by subscription | — |

Full-text search uses `websearch_to_tsquery('english', …)` against the `tsv` columns; vector search uses the
pgvector cosine operator `<=>` on `embedding`. Embeddings are optional (`AI_GATEWAY_API_KEY`); without them
retrieval falls back to full text.

### Query modules

`packages/core/src/db/` exposes typed functions, one module per area, all taking the `Db` first:

- `projects.ts`: `upsertProject`, `getProject`, `listProjects`, `setProjectSummary`, `upsertFileDigests`, `removeMissingFileDigests`, `listFileDigests`, `setFileSummaries`
- `guidance.ts`: providers, models, sources, guidance chunks (`replaceGuidance`, `pruneGuidance`, `setEmbeddings`, `vectorSearchGuidance`, `textSearchGuidance`), skills
- `memory.ts`: `addDecision`, `supersedeDecision`, `listDecisions`, `searchDecisions`, `upsertPreference`, `listPreferences`
- `events.ts`: `writeEvent`, `listEvents`, `usageSummary`
- `tokens.ts`: `createToken`, `findToken`, `listTokens`, `revokeToken`, `TOKEN_SCOPES`

`repo.ts` re-exports all of them as one namespace (`repo.getModel(h.db, id)`). The `Ledger` class in
`ledger/ledger.ts` is a thin adapter that writes `step.usage` events and holds the Gateway list-price table.

Above the query layer: `brief/` (`compileBrief`, `renderRulesFile`, `mergedPreferences`), `rules/owned-section.ts`,
`hooks/` (per-CLI installers, `planSetup`/`applyPlan`, the brief cache), `memory/capture.ts` (`captureDecisions`,
`parseTranscript`, the gates), `github/client.ts` (pull requests and issues over the GitHub App, an env token or
`gh`), `client/` (`RelayClient`: `localClient`, `httpClient`, site config). Tasks and workers are not in the database:
they live on the team's Vercel Board (`packages/core/src/board/`, `docs/WORKERS.md`). The tables of the earlier task
model (`tasks`, `workers`, `claims`, `queue_state`, `webhooks`, `webhook_deliveries`) stay in the schema, unused; no
shipped migration was edited.

### Configuration

- `DATABASE_URL` (env, optional): use Postgres over TCP instead of the embedded database.
- `AI_GATEWAY_API_KEY` (env, optional): enables embeddings for guidance and decisions.
- `RELAY_CAPTURE_GATE` (env, optional) or `capture.gateCommand` in `~/.harness/config.json`: the segment gate command.
- `RELAY_SITE`, `RELAY_TOKEN` (env, optional) or `site` in `~/.harness/config.json` plus `token` in
  `~/.harness/credentials.json` (0600): site mode, written by `relay setup --site`.
- `~/.harness/config.json`: `staleDays`, `gateway.embeddingModel`, `site`. No secrets are ever written there; the
  site token lives in `credentials.json` next to it.

`relay doctor` reports database reachability and schema version alongside the CLI login checks.

### The embedded database across PostgreSQL versions

The embedded database is PGlite, and each PGlite release is one PostgreSQL major: 0.5 is PostgreSQL 18, 0.6, which
relay pins now, is PostgreSQL 19. An engine opens only data directories of its own major, so after a relay update
that moves the pin, `~/.harness/relay.pglite` is a directory the new engine cannot read. relay looks at the
directory's `PG_VERSION` file before the engine does and fails with one line:

```text
relay: the database at ~/.harness/relay.pglite was written by PostgreSQL 18 and this relay runs PostgreSQL 19, which cannot open it. Run: relay db upgrade
```

`relay doctor` says the same on its `database` line: a failure in local mode, where the database is the machine's
memory, and a warning in site mode, where memory is the site's and the directory holds what the machine keeps for
itself (`relay link`'s file digests, the usage rows of its own digests and step checks, and onboarded vendor
guidance). The session-start hook prints it into the session instead of a brief, since a hook's errors otherwise go
only to `~/.harness/cache/hooks.log`. A worker in local mode says it when it starts and on the `memory` line of
`relay work status`, because its jobs then run on the thread's brief alone.

`relay db upgrade` is the whole way across. Until its last step the old directory stays in its place, opened only
the way every relay command opened it:

1. It asks the system which other processes have files under the directory open (`/proc` on Linux, `lsof`
   elsewhere) and stops, naming their pids, while one does: an agent session's relay MCP server in local mode,
   `relay work`, a local web app. PGlite takes no lock on a directory, and a process that went on writing into it
   through the swap would corrupt the new database, so there is no flag to skip this. A `postmaster.pid` left by a
   process that was killed is not a holder and does not stop it.
2. It gets the engine that wrote the directory (`@electric-sql/pglite@0.5.17` and its pgvector build) from the npm
   registry with `npm pack`, into a directory under `~/.harness/cache` that it deletes before it returns, and
   unpacks a tarball only when its sha512 is the one pinned in `packages/core/src/db/upgrade.ts`, the hash relay's
   lockfile held while that version was its dependency. The old engine is fetched and not shipped because one
   machine needs it once: as a dependency it would add a second Postgres, 26 MB, to every install for as long as
   the upgrade exists. `npm pack` is used because npm is how relay reached the machine, so the registry, proxy and
   certificates it is configured with apply.
3. It opens the old directory with that engine and builds a new one beside it (`relay.pglite.upgrading`) with this
   relay's engine: the schema from relay's own migrations, run up to the version the old database is at, then every
   table's rows through `COPY`, then the sequences' positions. Generated columns (the full-text `tsv`) are computed
   again by the new engine.
4. It reads each table back from the new database and compares the rows with what the old engine wrote, byte for
   byte. What the old database holds that relay's schema does not (a table, column, view, index, trigger or
   function someone added by hand) is not carried: the command names each one in a "not carried over" line, and
   they stay in the old directory.
5. It checks once more that no other process has the directory open, renames the old directory to
   `relay.pglite.pg18` and the new one into its place, and prints how many rows it carried and the `rm -rf` line
   for the backup. The backup is the database as it was; relay never deletes it.

A failure at any step before the last leaves `~/.harness/relay.pglite` as it was. If the machine stops between the
two renames of the last step, there is a backup and a finished new directory and nothing at `relay.pglite`: relay
does not start an empty database there, every command fails with a line that names `relay db upgrade`, and that
command puts the new directory in place. After the upgrade a relay older than this release cannot open
`relay.pglite`; the backup is the directory it reads.

`--fresh`, accepted only in site mode, skips the old engine and the network: it sets the directory aside and starts
an empty database, the digests, usage rows and guidance stay in the backup, and the next `relay link` in each repo
digests its files again, which costs model calls. `--dir <path>` upgrades a directory other than relay's own
(`RELAY_PGLITE_FILE` of a local web app). A lane's sandbox denies the backup and the directory under construction
like the database itself. In the container tier, `relay work container update` runs the command inside the
container, where the volume holds the database.
