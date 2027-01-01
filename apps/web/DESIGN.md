# relay web — design notes

## UX brief

1. Who: one person running several coding-agent subscriptions, plus the occasional collaborator they send a link to.
2. When: between tasks, on a phone from the couch, or on a second monitor while a runner is working.
3. First question, every time: "what just happened, and did anything stall?" The feed answers it in one glance.
4. Second question: "am I about to hit a plan cap?" Three meters sit in the header on every page, amber at 70, red at 90.
5. Third question, weekly: "is relay actually cutting context per call?" The usage page leads with that number against a baseline.
6. Decisions they make here: approve a PR (link out), re-run or re-label an issue (link out), stop using a lane that is near its cap, re-onboard a stale model.
7. They rarely type here. Anything an agent can do for itself (get access, join a machine, open a task) is self-serve, so the page shows the prompt to hand the agent, not a form. A form exists only as a fallback and opens from an explicit button (a sheet), never inline on the page. Tasks live on the team's Vercel Board and their results on GitHub; this site reads both and keeps neither.
8. Density follows the question: the feed is dense and keyboard-driven; project and info pages breathe.
9. Nothing animates for decoration. Motion only confirms a state change (new events, meter refresh).
10. `/info` is the front door for newcomers and agents alike: it must read well on a phone in a chat preview.

## Information architecture

Three places, three jobs. Keep them that way when adding a page.

- Primary nav (`components/shell/nav.tsx`): the objects a viewer looks at daily. Signed in: Board (`/`, with Feed and History as its second and third tabs at `/feed` and `/history`), Projects, Assets, Usage. A column that overflows opens in place ("Show N more"); Done holds the newest ten and ends in a link to History, the archive of every task newest first with state and project pills and "Older" paging (`components/board/history-page.tsx`); `/tasks` redirects to the board, and a task's page is `/tasks/<id>` (the ID the board gave it) with "Board" as its breadcrumb. Anonymous: Overview (`/`), Docs, with Sign in on the right. Five short labels fit one row at 375px; the nav wraps, never scrolls.
- Avatar menu (`components/shell/viewer-menu.tsx`): the viewer and what they configure once. Login (with "demo" in mock mode), then Workers, In hand (`/hand`), Wall (`/wall`), Access (`/access`), GitHub App (`/setup/github`), the theme as System / Light / Dark, then Overview (`/info`), Docs, Sign out. Anonymous visitors have no avatar; their theme control is in the footer.
- Footer (`components/shell/site-footer.tsx`): the public and reference pages, in this order: Overview · Docs · API · OpenAPI · llms.txt · About · Contact · Privacy · Source.

The header is one row at `lg` and up (brand · nav · meters · avatar) and two rows below (brand · meter pill · avatar, then the nav), under 110px of chrome on a phone. The three plan meters show as bars at `lg` and collapse to one pill (the highest percentage, in its tone, the three windows in a tooltip) below; both link to `/usage`. The landing is "Overview" wherever it is named; its path stays `/info` for signed-in viewers and `/` for everyone else.

## Tokens

- Surfaces: `--background` zinc-50 / zinc-950, `--card` one step off. Borders hairline, never shadows for separation.
- One accent: `--primary` oklch(0.55 0.13 235) light, oklch(0.72 0.12 235) dark. Used for links, focus, selected row, the Claude series. Nothing else is tinted.
- Status, reserved: `--ok` green, `--warn` amber, `--bad` red. Shown with an icon or label, never color alone.
- Chart series (validated adjacent-pair palette): blue `#2a78d6`/`#3987e5`, orange `#eb6834`/`#d95926`, aqua `#1baf7a`/`#199e70`.
- Type: Geist Sans for prose, Geist Mono for ids, costs, tokens, timestamps, commands. Tabular figures only in columns.
- Radius 6px. Spacing: feed rows 32px tall; detail pages use 24px gaps.

## Visuals

### Board (`/`, `components/board/board.tsx`)

What it shows: every task on the team's Vercel Board as a card in the column of its state, left to right **Held · Queue · Running · Review · Failed · Done**. The board keeps nine states (`RelayState` in core); `columnOf` in `lib/tasks.ts` folds them into the six columns: Queue is `queued` and `waiting` (with the tasks it waits for), Review is `review` and work an eval step is still looking at (`blocked`, `awaiting_eval`, marked with the step, its lane and its task), Held is the gate's `held` and any other hold with its reason, Done is `done` and `closed`. Queue, Running, Review and Done are always drawn so an empty board still names the steps; Held and Failed appear only when they hold something, Held first because a person should read those before anything else waits on a decision. A card is the task's title (a link to its page), its project in mono, the lane pill, the model when one was asked for, when it was opened, the worker holding it while it runs (with its state when not online), the pull request its hold names as a link, the gate's reason on a held card and the worker's reason on a failed one. **The decision is on the card**, enabled by state the way core's task functions accept it (`decisionsFor`): Approve and Request changes in `review`, Release on `held`, Requeue on anything but a finished or a running task, Close on anything not finished; the same client components and server actions as the task page (`components/tasks/*`), in their small size. The cards are read from the board on every render (`lib/board-read.ts`), with no copy in the database. A column shows its newest 25 cards (10 for Failed and Done); "Show N more" (`?all=<column>`) opens the whole column in place. The page re-renders itself every 20 s while visible (`components/board/auto-refresh.tsx`); an open sheet survives the tick. The header has the three tabs (Board, Feed, History), the agent prompt for driving reviews from chat, and three numbers: in motion, waiting on you (tasks and assets), workers online. A board that cannot be read is one `Alert` in place of the cards, with the board's own words and the fix. Below `sm` the columns stack, to `lg` they pair up, and from `lg` every column is on screen sharing the width equally: the whole board is visible without scrolling sideways, which is the point of a board.

**A task whose deliverable is its outputs.** A nodes-lane task (a production, `docs/PRODUCTIONS.md`) ends in review with files attached to its thread instead of a pull request. Its card says so where a PR card shows its PR line, and its Approve button reads **Approve outputs** (two clicks, like the merge). The task page lists the outputs (name, kind, size, version) in an "Outputs" card.

**A plan, and a report.** A planning task ends in review with a plan instead of a pull request: its summary and `plan.json` are in the thread. Its card says "Proposes a plan" and its Approve button reads **Approve plan**, armed as "Open its tasks now" with the line that nothing was opened yet; the tasks it opened are linked from the outcome and, once the task is done, from its page ("Opened by this plan"). Request changes sends it back to be planned again. A task whose deliverable is what the lane wrote (a report) has nothing to merge: its button reads **Mark as read**. The words for each kind are in `lib/review.ts`; `reviewKind` in `lib/tasks.ts` reads the kind from the hold, as core's approval does.

**Waiting for a worker.** A queued card that none of the owner's machines can take now, and that has waited past the deployment's threshold, carries one quiet block under its "why" line: "Waiting for a worker for 22m", then two choices. **Run in cloud (about $0.74, cap $1.48)** is `outline`, never the primary button, because spending is not the default; it opens a sheet that says what approving starts, the estimate ("no history yet" under three past runs), the cap as the one field, and the primary button "Approve up to $1.48". **Keep waiting** is `ghost` and only folds the block to "Waiting for one of your workers. Other options" for that viewer. Once a run is approved the block is one sentence instead: where the start stands, and, when the run ended with the task back in the queue, that nothing more starts by itself. The same component is on the task page in a card above Decide (`components/tasks/cloud-offer.tsx`). In the demo a worker serves every lane, so no card shows it.

**The task page** (`/tasks/<id>`, `app/tasks/[id]/page.tsx`) reads one thread from the board: the title, state, project, lane, model, repository and the issue it answers; a Held card with the gate's reason while it is held; the paid-run card when one is offered or approved; a Decide card with the decisions its state allows; the pull request its hold names, the hold, what it needs and who holds the claim until when; the task's own text; a **Grants** card; the outputs; the usage rows its runs posted; and the thread in order, relay's own lines (`log`, `result`, `note`, `brief`) marked with a mono pill and people's notes with their `ActorChip`. Data blocks are never shown raw. The Grants card lists the capability sets the project's profile defines (the set's name in mono, the names of its variables and its hosts, never a value), each with a `granted` pill in the ok tone or a **Grant** button (`outline sm`, two clicks like Release); one line when the profile defines none or could not be read; and a last line under a hairline for the paid sandbox run (approved up to how much, none, or never for this project).

**The project filter.** One quiet row of pills under the description (`components/board/project-filter.tsx`): "All" first, then every project slug in mono, the current one in the primary tone, drawn only when there is more than one project. Each pill is a link to `/?project=<slug>` so the filter lives in the URL and survives the refresh and the "Show N more" links; "All" is `/`. A filtered board reads that project's queue only. A `lane`, `actor` or `kind` in the query string still lands on `/feed` with its filters (`lib/home-query.ts`). The "waiting on you" asset count follows the filter.

The feed (`/feed`) is the second tab: the same filters and keyboard as before, the "waiting on you" number linking back to the board. Nothing animates on the board: a state change is a card moving to another column on the next refresh, which is the one motion that means something (item 9 above).

### In hand (`/hand`, `components/hand/hand.tsx`)

The page for the tablet or phone held while the wall is across the room (`docs/OFFICE.md`). The wall shows; this page decides. It keeps the site's header, since from here you go on to a task or an asset.

- **Waiting for you** is one column in the order to act (core's `standing`: requests, holds, reviews, then what failed or is blocked). Each row is the board's own card (`TaskCard` in `components/board/board.tsx`) with two differences: a first line in the warn tone that says what the task asks, in the wall's words (`board.askLine`), and `size="lg"`: a larger title and 40px buttons, for a finger. Do not write a second card or a second set of actions for this page; a rule added to the board's card must hold here.
- **Wall** is the remote: one line that says what is up, `Clear wall` beside it while something is, then tiles of assets (thumbnail, title, the "needs review" badge) with `Show` as the default button and `Add` as `outline`, shown only while something is up and there is room. A staged tile says "On the wall" in the ok tone in place of its buttons. Two tiles across beside the list from `lg`; under the list, four across on a tablet held upright and two on a phone. The remote's buttons are `lg` too.
- Side by side from `lg` (a tablet held sideways), stacked below it, with the intro's link jumping to the remote.
- Nothing waiting is one sentence in large muted type, as on the wall. The watch's problems are `Alert`s above both parts, as on the Workers page.
- Two-step buttons (approve, release, accept, grant) share `useArmed` (`components/tasks/use-armed.ts`): they disarm on blur and, because a tap gives a button no focus to lose, by themselves after 6 seconds. Their hints say "Press again", which is true of a mouse and a finger.
- No forms: every action here is a tap, and the ones that take words (a note with a send-back, a lane for a requeue) open the same sheets as on the board.

### Wall (`/wall`, `components/wall/wall.tsx`)

The one page read from across a room, on a screen nobody touches (`docs/OFFICE.md`). It has its own rules, and they are the reverse of the board's in two ways: nothing on it is interactive, and its type scales with the screen.

- **No chrome.** `components/shell/chrome.tsx` leaves the header, the footer and the page column off the paths in `BARE`. No links, no buttons, no hover states: a decision is made on the task's or the asset's page, on a device in hand. Do not add a control here.
- **Sizes follow the viewport.** The root sets `font-size: clamp(13px, 1.3vw, 34px)` and everything inside is in `em`, so a 1080p television and a 5K display show the same layout. The content must fit one screen without scrolling at 16:9; rows that do not fit are counted in a last line ("and 4 more"), never scrolled.
- **Status mode**, two columns under one line of header (date and time, workers, the header's plan meters in the header's tones). Left, the wider one: **Waiting for you** (the verb first in the warn tone, because it is the one thing on the screen that asks for something: "Accept the request", "Review and merge", then the title on one line). Right: **Under way** (title, worker, then the queued count) above **Finished in the last 12h**. Nothing waiting is one calm sentence in large type, not an empty list.
- **Problems** are a band above the columns, `bad` in the bad tone and `warn` in the warn tone, each with its fix in mono. While something is staged only `bad` ones show.
- **Stage mode.** One to four assets fill the screen (one, two side by side, a 2×2 grid), each letterboxed on black with its title and version on a small label over its lower left corner. Under them, on its own line, the note when there is one and always who changed the stage last, with the actor's kind (`human:…`, `bot:…`) so a token named like a person reads as a bot; then the status as one line. A video plays muted in a loop. No transition between modes: the page redraws.
- It redraws every 20 seconds and a small client poller (`stage-watch.tsx`) redraws it sooner when the stage changes. A staged asset keeps the view URL it was drawn with for 45 minutes and then takes the newest one, so a video does not restart on every redraw and no URL runs out while it is up.

The controls for the stage are on the asset's page (`components/assets/wall-controls.tsx`): "Show on wall" (the default button), "Add beside" and, while something is up, "Clear wall" (both `outline`), under the review controls, one click each because nothing they do is hard to undo.

## Component idioms

One way to do each small thing, so the app reads as one hand. Reuse these before writing a span with classes; they live in `components/ui`.

- **Pill** (`pill.tsx`): the one small label. Hairline border in its tone (`muted`, `primary`, `ok`, `warn`, `bad`), `sm` or `md`, `mono` for identifiers (lanes, codes, tags), sans for words (`demo`, `revoked`). `asChild` makes it a link or list item. Never a filled chip.
- **StatusBadge** (`status-badge.tsx`): icon + word + tone, hint in `title`, built on Pill. A domain maps its value to `{icon, tone, label, hint}` in a thin wrapper (`components/assets/status-badge.tsx`, `components/tasks/state-badge.tsx`, `components/model-status.tsx`, the worker map on `/workers`) and renders this; status is never color alone.
- **SectionHeading** (`section-heading.tsx`): every heading under an h1 is `text-sm font-medium`, with an optional mono `count` and an `action` slot on the right (a link, an `sm` button, a key hint). h1 is `text-2xl` on app pages and `text-3xl` on the landing and docs articles. No uppercase eyebrows.
- **EmptyState** (`empty-state.tsx`): a dashed box with a title, one line saying where the things come from, and the `command` that fills the list with a copy button. Every empty list uses it, including the small ones on Access.
- **Breadcrumb** (`breadcrumb.tsx`): the trail above a detail page's h1, `Parent / current`, `mono` for ids; extra items (a source link) go in `children` on the same line.
- **Kbd** (`kbd.tsx`): a key as the keyboard shows it. Inside a filled button, pass a class that drops the background.
- **Collapsible** / **Disclosure** (`collapsible.tsx`): Radix Collapsible; `Disclosure` is the "Show 3 revoked or expired" text trigger with its content folded under it. **ToggleGroup** (`toggle-group.tsx`) is the bordered strip of mutually exclusive choices (the usage window); the meters are not toggles.
- **PromptCard**: the Access page's "Connect an agent" card is the reference. A bordered card: heading, one line of what to do with it, the prompt as muted small text, a CopyButton top-right, and under a hairline the fallback actions ("Other ways in") as `outline sm` buttons that open sheets. A page that wants the viewer to hand something to an agent copies this shape instead of a form (brief item 7).
- **Sheet for forms**: anything a person types (a note, an invite, a token by hand, a requeue) is a `Sheet` opened from an explicit button, with its own title, one line of consequence, the fields, one primary button and the outcome inside the sheet. Nothing is a form inline on the page.
- **Buttons**: the primary decision is `default` (Approve, Create, Send); the opposing decision is `outline` (Deny, Reject, Request changes); a row-level revoke or remove is `ghost` with `hover:text-destructive`; nothing else is red. Irreversible actions (merge, asset approve) take two steps: the first click or key arms the button and changes its label, the second confirms, blur or Escape disarms. One size per context: `sm` in rows and section-heading actions, `default` on detail pages and in sheets; `lg` is unused.
- **Times**: `lib/format.ts` only (`fmtAgo`, `fmtUntil`, `fmtDate`, `clockIn` in the viewer zone from `lib/tz.ts`); `RelTime` (`rel-time.tsx`) renders a relative time against the page's `now` with the ISO instant in `title` and `dateTime`. No `toLocaleString`, no UTC suffixes, no hand-rolled relative formatter.
- **Actors**: an actor string (`human:kyle`, `bot:concierge`, `runner:studio`, `agent:claude`) is always `ActorChip` (`components/feed/actor-chip.tsx`): the shape says the kind, the name is sans. Never print the raw string.
- **Scopes**: `ScopeList` (`scope-list.tsx`): code chips in a row where they are only names (Access rows), one per line with the description where the reader decides (activate, authorize); `ScopeCode` is the chip on its own (the scope picker).
- **Mono**: Geist Mono for ids, `#n`, versions, costs, sizes, times, scopes, event kinds, mimes, hostnames and commands. Sans for people and client names, token and invite names, state words, kinds, and every sentence, including notes a person writes.

## Rationale

"Mission control, calm." A dashboard of gauges invites staring; a feed invites reading. The meters are small because most of the time they are fine, and they turn amber or red exactly when they are not. Light and dark both follow the OS and can be toggled; the accent is one hue so that status colors keep their meaning.
