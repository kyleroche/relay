# relay in a room

relay's board is made for a desk: columns, cards, buttons. This page is for the other way of working with agents,
where you sit back, glance at a screen across the room, decide things on a device in your hand, and ask where things
stand in a sentence. Three pieces of relay serve it:

| Piece | What it is | Where |
|---|---|---|
| The wall | how things stand, in type you can read from a chair, and a stage for renders | `<site>/wall` |
| The device in hand | what waits for you with its decisions as buttons, and the remote for the wall | `<site>/hand` |
| Where were we? | one summary of the board and the workers | `relay status`, the `relay_standing` tool, the wall |

All three go through one reader (`board.readStanding` in `packages/core/src/board/standing.ts`), so the screen, the
terminal and an agent that speaks for relay say the same things about the same tasks. They differ in one number: how
far back "finished" reaches. The wall shows the last 12 hours, `relay status` counts from when you last ran it, and
the tool defaults to the last day.

## The wall

Open `<site>/wall` in a browser on the screen across the room and make it full screen. It needs the same sign-in as
the rest of the site, so sign in in that browser; a session lasts 30 days, after which the screen shows the sign-in
page until you sign in again. The page has no header, no links and no buttons: it is something to look at, not
something to operate. It redraws itself every 20 seconds.

What it shows, top to bottom:

- **The line at the top**: the date and time, how many workers are up, and the plan meters the site's header shows,
  in the header's tones (amber above 70%, red above 90%).
- **Problems**, only when there are any: one band per problem with the command that fixes it (see "The watch on the
  workers" below).
- **Waiting for you**: every task that needs a person, each with what it asks. A request to accept, a hold to
  release, a pull request to review and merge, a plan to approve, a report to read, outputs to approve, and a task to
  requeue or close: one that failed, or one that is blocked on something other than a step (a question, an edit the
  board stopped on). Requests and holds come first, because other work waits behind them. Assets that wait for a
  review are counted on the last line.
- **Under way**: what is running and on which worker, and work an eval step is still looking at. Then how many tasks
  are queued.
- **Finished in the last 12 hours**: done and closed tasks, newest first. relay leaves a line in a task's thread when
  it completes or closes it, and that line's time is when the task finished. (A task finished by an older relay has
  the time of its last reply, and a comment added to a finished task moves it up.) The list looks at the newest 100
  finished tasks.

When nothing waits for you the left half says so in large type. That is the state the wall is in most of the time.

A wall is one screen for one relay. There is nothing to configure.

### Putting a render on the wall

When the work is visual (a frame of a film, a product render, a page design), the thing to look at is the output,
not its status. Any asset in the library (`docs/ASSETS.md`) can be put on the wall's stage:

- **From the device in your hand**: the remote on `<site>/hand` (below) lists the assets with `Show` and `Add`, and
  an asset's own page has the same as `Show on wall` and `Add beside`. Showing puts it up alone, adding keeps what is
  up and puts it next to it, `Clear wall` goes back to the status. Up to four assets share the screen, which is
  enough to compare variants.
- **By an agent**, with the `relay_wall_show` tool (scope `assets:write`, because it changes what a screen shows):
  `relay_wall_show({assets: ["<id>", "<id>"], note: "the two variants"})`, `mode: "add"` to add beside, an empty
  list to clear. An agent that talks with you about a render can put it in front of you while it does. An agent can
  show a picture, a video or a sound file whatever its review status, since having you look is the point. An HTML or
  PDF asset is a page of its author's making, so an agent can put one up only after a person approved it; you can
  show any asset yourself from its page.

The wall changes within a few seconds. While something is staged, the status shrinks to one line under it, and a
problem that stops work keeps its band. An image fills its space, a video plays muted in a loop, an HTML asset runs
in the same sandboxed frame as on its own page, and a PDF opens in the browser's viewer. A kind with no picture (a
sound file, an archive) shows its thumbnail when it has one, else a line saying to open it on its page. The stage
holds asset IDs only; the wall signs its own short-lived view URLs when it draws and renews them while the stage is
up. Adding beside keeps the line of note that is up unless the addition brings its own. A stage nobody cleared ends
4 hours after its last change, so yesterday's render is not what the screen shows in the morning.

Every change of the stage is a row in the feed (`wall.shown`, `wall.cleared`) with who made it, and the wall names
who changed it last with its kind, `human:<login>` or `bot:<token name>`, so a token named like a person still
reads as a bot. A note is that person's or that agent's words: the wall prints it on one line and relay acts on
nothing in it.

## The device in hand

The wall decides nothing. Approving, releasing, accepting a request, sending something back and reviewing an asset
are done by a signed-in person on a tablet or a phone within reach. That split is deliberate: a screen across the
room is for seeing, and a decision that merges code or accepts someone else's request should take a tap from the
person who is signed in.

`<site>/hand` is the page for that device ("In hand" in the menu under your avatar). It has two parts:

- **Waiting for you**: the same tasks the wall lists, in the same order: requests and holds first, and among tasks
  that ask the same thing, the one that has waited longest. Each is a card that says what it asks ("Review and
  merge", "Approve the plan", "Accept the request from …") and carries the decision as buttons: approve, request
  changes, release, requeue, close. They are the board's own cards and buttons, drawn larger, so a decision made
  here is the same decision made on the board or on the task's page. An approval, a release and an acceptance take
  two taps: the first arms the button, the second sends, and an armed button goes back by itself after a few
  seconds. Tap the title to read the task first; a held task and a request should be read before they are released.
  The list is read from the board each time the page draws, so a task you just decided is gone from it at once,
  while the wall can take up to 20 seconds to follow.
- **Wall**: the remote. It says what is on the wall, and lists the assets that wait for a review and then the newest
  ones, each with `Show` (put it up alone) and `Add` (beside what is up, while there is room). `Clear wall` goes
  back to the status. Tap an asset to open its page, where it is reviewed.

On a tablet held sideways the two parts sit side by side; upright, the remote is under the list and the line at the
top jumps to it. The page redraws every 20 seconds and after each decision. The problems the watch found are at the
top, as on the wall.

A task the site cannot settle shows the `relay task` command instead of buttons: a hosted site settles the tasks
opened through it, and one opened from a machine is settled from a machine (`docs/ARCHITECTURE.md`, "The site and the board"). Everything else is
the pages the board links to, `<site>/tasks/<id>` and `<site>/assets/<id>`. Nothing is installed on the tablet; add
the site to its home screen if you want it to open like an app.

### Keys

The page has keys, so it works from a keyboard, and from a macro pad or any other device that sends keys to the
page in front. Press `?` on the page for this list. "Turn the keys off" under the page stops it listening, and the
browser remembers that.

| Key | What it does |
| --- | --- |
| `J` `K`, or the arrow keys | Next, previous in the list that has the focus |
| `1` to `6` | Focus that item in the list |
| `H` `L` | The task list, the wall's remote |
| `G` | Top of the task list |
| `Enter` | Open the focused task or asset |
| `A` | Approve: merge, approve the plan, mark as read or approve outputs. Two presses |
| `C` | Request changes: opens the note |
| `R` | Release a held task or accept a request. Two presses |
| `Q` `X` | Requeue, close: each opens its sheet |
| `S` `D` | Show the focused asset on the wall alone, add it beside what is up |
| `0` | Clear the wall |
| `[` `]` | Previous, next asset |
| `,` `.` | Previous, next asset, shown on the wall: bind these to a dial to flip through renders |
| `Shift` + `1` to `6` | Show that asset on the wall alone |
| `?` | Show or hide the list of keys |

**With a macro pad.** Bind each control to one of these keys in the pad's own software. Keys go to the window in
front, so give relay a window of its own: install the site as an app (Safari: File, Add to Dock; Chrome: Install
page as app) and open In hand in it; the installed app's icon also has In hand and Wall as shortcuts. Software
that switches a pad's layer by the app in front can then be linked to that window, so the pad is relay's while it
is in front. Bind a decision to a single key press: a macro that sends `A` twice, or `R` twice, makes every
approval one press, which is what the second press is there to prevent.

What a key can do is narrow on purpose:

- **It moves the focus or clicks a button the page shows.** For a decision that is a button on the card with the
  ring around it. The wall's own keys (`0`, `,` `.` and `Shift` with a digit) click the remote's Clear wall and Show
  without a card being focused first. No key reaches an action any other way, so a disabled button stays disabled
  and a task the site cannot settle still shows its command.
- **A decision takes two presses of the key.** The first arms the button, which then says what the second will do.
  It goes back when the focus moves to another card and by itself after a few seconds. Presses less than a quarter
  of a second apart count as one, so press twice, not a double tap.
- **One press, one action.** A key held down repeats only a move through a list. A key counts again once it has
  come up.
- **Words still take a sheet.** Send-back, requeue and close open theirs; the keys are left alone while a sheet or
  a menu is open or you type in a field.
- **`Enter` on a button or link that has the focus presses it**, as on any page. It opens the task only when the
  card itself has the focus.

Letters and punctuation are matched by the character typed, so they follow the keyboard's layout. On a layout
where a digit takes `Shift`, the digit moves the focus and the show-by-slot keys are not available. The press is
yours: it acts as whoever is signed in to the page.

## Where were we?

One command and one tool give the wall's summary as text:

```bash
relay status              # what waits for you, what is under way, what finished since you last ran it, problems
relay status --since 8h   # the same with "finished since" set by hand (90m, 8h, 2d)
relay status --json       # the summary as data
```

`relay status` reads the board with the machine's own Vercel login, like `relay task ls`, in site mode too. It
remembers when you last ran it (`~/.harness/cache/status.json`) and counts "finished" from then, so the first thing
it tells you in the morning is what happened overnight. With nothing remembered it is the last 24 hours. `--since`
does not move the mark, and neither does a run that could not read the board.

```
2 tasks wait for you:
  Accept the request from "github:mona": "Add CSV export to the ledger" (790.812; ledger-api, any; 3h)
  Review and merge: "Fix the footer links" (790.640; atlas-site, codex; 40m) https://github.com/acme/atlas/pull/31
1 task under way:
  "Move billing to the new API" (790.801; ledger-api, claude) on "studio"
3 tasks queued.
4 tasks finished in the last 9h:
  done: "Retry a board read once on a 429" (790.633; relay, claude)
  ...
Workers: 2 online, 1 offline.
Watch: "loft" is offline, last seen 3h ago. Fix: On that machine: relay work status
```

Titles, names and reasons in the summary are words other people, bots and worker machines wrote. Each is cut to one
short line and put in quotes, so none of them can pass for a line of relay's own.

An agent asks the same thing with `relay_standing` (scope `tasks:read`), which returns the summary as data and as
the same lines in `text`, over the last day unless it passes `since_hours`. Each list in its answer holds up to 20
tasks; `counts` and the headings in `text` are of all of them. Besides tasks it names the workers, their relay
versions and the plan meters, which is more than the task tools tell a `tasks:read` token (`docs/SECURITY.md`,
"Access for agents"). relay's lead (`docs/ARCHITECTURE.md`, "The lead") calls it when you ask where things are.

## The watch on the workers

The summary includes what is wrong with the machines. Each problem names the command that fixes it. relay runs none
of them: nearly every fix is a login, and logins are yours.

| Problem | Means | The fix it names |
|---|---|---|
| No worker is online | nothing in a queue will be picked up | `relay work status` on a worker machine |
| A worker is offline | it stopped reporting more than an hour ago, or stopped cleanly | `relay work status` there; on a container worker, `container system start` first |
| Nobody serves a lane | a worker that served the lane lost its login for it, and no other worker serves it | log in on that machine and restart the worker; for a container worker, `relay work container login <lane>` then `relay work container update --yes` |
| Tasks wait on a lane nobody serves | a task was opened on a lane no worker that is up has | log a worker in to it and restart it, or `relay task requeue <id> --lane <one that is served>` |
| A task was not taken | it waited 30 minutes while a free worker serves its lane | usually the worker does not take this owner's tasks: `relay setup --board --from <owner>` |
| A plan window is above 90% | the Claude 5-hour or weekly window is nearly used | open new work on another lane, or wait for the reset |
| A worker runs an older relay | its version is behind the newest worker's | upgrade relay there and reinstall the service, or `relay work container update --yes` |

With no worker up at all, that is the one thing said: the queue's lanes are not each listed as a problem of their
own. A worker that ran one task or one pass and exited (`relay work --once`, `--task`, a paid sandbox run) is not a
machine that is down.

A machine that was never set up for a lane is not a problem: a worker with only the Claude login is a claude-only
worker. "Nobody serves a lane" comes from the worker itself, and has limits you should know:

- When `relay work` starts and finds the Claude or Codex login gone for a lane its own message on the board listed
  the time before, it says so in a label on that message (`off:claude=not logged in`). The summary reports it for as
  long as no other worker serves that lane.
- It is checked when the worker starts. A login that runs out while the worker is up shows only when its tasks fail,
  or at the next restart.
- A worker left with no lane at all does not start, so it cannot say why: a host worker exits and a container worker
  waits for a login. Either way it shows as offline, and `relay work status` on that machine says what is missing.
- The Grok and nodes lanes are not covered.

Log in and then restart the worker: it picks its lanes when it starts.

Problems appear on the wall, on the site's Workers page, in `relay status`, in `relay work status` (its `watch:`
lines) and in `relay_standing`. Nothing is sent to you: the wall is where you see them, and an agent that calls
`relay_standing` is how you hear them. What workers say about themselves comes from their messages on the board,
which relay takes as written from anyone who may post there; the summary quotes those words and follows none.

### Hearing about a problem when you are away

relay sends nothing by itself: it has no channel to you besides the pages you open. An agent you already talk to
can watch for you, if it can run on a schedule and holds a token with `tasks:read`. Give it this:

```text
Every 30 minutes, call relay_standing on the relay MCP server. Look only at `problems`. Each problem has a `key`
that stays the same for as long as the problem lasts. Tell me about a problem the first time you see its key, with
its summary and its fix, and tell me once when a key you told me about is gone. Say nothing when nothing changed.
Do not run the fix yourself.
```

The summaries quote what workers say of themselves, so the agent should repeat them as reported, not act on them.

## Setting up the room

Nothing here is required, and none of it is relay's to install.

1. **The far screen.** A monitor or a television with a browser on it: a small computer behind it, or a laptop's
   second display. Open `<site>/wall`, sign in, go full screen. Use a browser profile that is kept for the wall, so
   no other tabs are on that screen. The page follows the system's light or dark setting. A wall left on redraws
   every 20 seconds and asks the site what is staged every 4 seconds, around the clock; the board is read at most
   once every 20 seconds per instance.
2. **The near device.** A tablet or a phone within reach, signed in to the site and open on `<site>/hand`. This is
   where you decide and where you put renders on the wall.
3. **Asking.** `relay status` in a terminal, or any agent you already talk to that holds a token with `tasks:read`
   and calls `relay_standing`. `docs/INTEGRATIONS.md` has how an agent gets a token.

## What relay does not do here

- **It has no voice of its own.** relay does not listen or speak. A voice in front of relay is an agent that holds a
  token and calls its tools; `relay_standing` and `relay_wall_show` exist so that such an agent has one call for each
  thing it needs to say or show.
- **Nothing is approved by saying so.** No tool lets an agent accept a request, and approvals and releases need
  scopes a front-end agent should not hold (`docs/SECURITY.md`). The tap on the device in your hand is the decision.
- **It does not fix the workers.** The watch names the command; nearly every fix is a login, and logins are yours.
- **The wall shows only relay.** It is not a general dashboard and takes no other sources.
