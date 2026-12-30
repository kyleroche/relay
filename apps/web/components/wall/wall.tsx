import { board } from "@relay/core";
import { RelayMark } from "@/components/shell/relay-mark";
import { WallStage } from "@/components/wall/stage";
import { fmtPercent, meterTone } from "@/lib/format";
import type { PlanMeter } from "@/lib/types";
import { clockIn, dateIn } from "@/lib/tz";
import { cn } from "@/lib/utils";
import type { WallView } from "@/lib/wall";

/**
 * The wall's one screen (DESIGN.md, "Wall"). Every size is relative to the screen's width, so it reads the same on a
 * monitor and on a television across the room. Titles and reasons are other people's and workers' words: they are
 * printed as text and nothing here follows them.
 */

/** How many rows a list shows before it says how many more there are. */
const NEEDS_SHOWN = 6;
const UNDER_WAY_SHOWN = 5;
const FINISHED_SHOWN = 5;

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;
const since = (iso: string, now: number): string => board.span(now - Date.parse(iso));

function Where({ t }: { t: board.StandingTask }) {
  return (
    <span className="font-mono text-[0.8em] text-muted-foreground">
      {[t.project, t.lane].filter(Boolean).join(" · ")}
    </span>
  );
}

function More({ n }: { n: number }) {
  return n > 0 ? <li className="text-[0.9em] text-muted-foreground">and {n} more</li> : null;
}

function Heading({ children, count, tone }: { children: React.ReactNode; count?: number; tone?: "warn" | "bad" }) {
  return (
    <h2 className="flex items-baseline gap-[0.6em] text-[1.05em] font-medium text-muted-foreground">
      {children}
      {count !== undefined && <span className={cn("font-mono tabular-nums", tone === "warn" && "text-warn", tone === "bad" && "text-bad")}>{count}</span>}
    </h2>
  );
}

function Problems({ problems }: { problems: board.FleetProblem[] }) {
  if (!problems.length) return null;
  return (
    <ul className="flex flex-col gap-[0.5em]" aria-label="Problems">
      {problems.map((p) => (
        <li key={p.key} className={cn("rounded-md border px-[1em] py-[0.6em]", p.severity === "bad" ? "border-bad/50 bg-bad/10" : "border-warn/50 bg-warn/10")}>
          <p className="text-[1.15em] leading-snug">
            <span className={cn("mr-[0.5em] font-medium", p.severity === "bad" ? "text-bad" : "text-warn")}>{p.severity === "bad" ? "Problem" : "Watch"}</span>
            {p.summary}
          </p>
          <p className="mt-[0.2em] font-mono text-[0.8em] text-muted-foreground">{p.fix}</p>
        </li>
      ))}
    </ul>
  );
}

function Meters({ s, meters }: { s: board.Standing; meters: PlanMeter[] }) {
  const w = s.workers;
  const up = w.online + w.idle;
  return (
    <dl className="flex items-baseline gap-[1.6em] font-mono text-[0.95em] tabular-nums">
      <div className="flex items-baseline gap-[0.5em]">
        <dt className="font-sans text-muted-foreground">Workers</dt>
        <dd className={cn(up === 0 && "text-bad", up > 0 && w.offline > 0 && "text-warn")}>
          {up} up{w.offline ? `, ${w.offline} offline` : ""}
        </dd>
      </div>
      {/* the header's own meters and tones (components/meters/plan-meters.tsx) */}
      {meters.map((m) => {
        const tone = meterTone(m.percentUsed);
        return (
          <div key={m.id} className="flex items-baseline gap-[0.5em]">
            <dt className="font-sans text-muted-foreground">{m.label}</dt>
            <dd className={cn(tone === "bad" && "text-bad", tone === "warn" && "text-warn")}>{fmtPercent(m.percentUsed ?? 0)}</dd>
          </div>
        );
      })}
    </dl>
  );
}

/** One line of how things stand, for under the stage. */
function Strip({ s, pendingAssets }: { s: board.Standing; pendingAssets: number }) {
  const bad = s.problems.filter((p) => p.severity === "bad").length;
  return (
    <p className="flex flex-wrap items-baseline gap-x-[1.4em] text-[1em]">
      <span className={cn(s.needs_you.length > 0 && "text-warn")}>{s.needs_you.length ? `${plural(s.needs_you.length, "task")} for you` : "Nothing waits for you"}</span>
      {pendingAssets > 0 && <span className="text-warn">{plural(pendingAssets, "asset")} to review</span>}
      <span className="text-muted-foreground">{s.under_way.length} under way</span>
      <span className="text-muted-foreground">{s.queued} queued</span>
      {s.problems.length > 0 && <span className={bad ? "text-bad" : "text-warn"}>{plural(s.problems.length, "problem")}</span>}
    </p>
  );
}

function Status({ s, pendingAssets, now }: { s: board.Standing; pendingAssets: number; now: number }) {
  const needs = s.needs_you.slice(0, NEEDS_SHOWN - (pendingAssets ? 1 : 0));
  const under = s.under_way.slice(0, UNDER_WAY_SHOWN);
  const finished = s.finished.slice(0, FINISHED_SHOWN);
  const quiet = !s.needs_you.length && !pendingAssets;
  return (
    <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,3fr)_minmax(0,2fr)] gap-[3vw]">
      <section aria-labelledby="wall-needs" className="flex min-h-0 flex-col gap-[0.8em] overflow-hidden">
        <Heading count={s.needs_you.length + pendingAssets} tone={quiet ? undefined : "warn"}>
          <span id="wall-needs">Waiting for you</span>
        </Heading>
        {quiet ? (
          <p className="text-[2.2em] font-medium leading-tight tracking-tight text-muted-foreground">Nothing waits for you.</p>
        ) : (
          <ul className="flex flex-col gap-[0.75em]">
            {needs.map((t) => (
              <li key={t.id}>
                <p className="flex items-baseline gap-[0.6em] text-[0.9em]">
                  <span className="text-warn">
                    {board.ASK_VERB[t.ask!]}
                    {t.requester ? ` from ${t.requester}` : ""}
                  </span>
                  <Where t={t} />
                  <span className="font-mono text-[0.8em] text-muted-foreground">{since(t.at, now)}</span>
                </p>
                <p className="line-clamp-1 text-[1.55em] font-medium leading-tight tracking-tight">{t.title}</p>
              </li>
            ))}
            <More n={s.needs_you.length - needs.length} />
            {pendingAssets > 0 && (
              <li>
                <p className="text-[0.9em] text-warn">Review</p>
                <p className="text-[1.55em] font-medium leading-tight tracking-tight">{plural(pendingAssets, "asset")} in the library</p>
              </li>
            )}
          </ul>
        )}
      </section>

      <div className="flex min-h-0 flex-col gap-[2em] overflow-hidden">
        <section aria-labelledby="wall-under" className="flex flex-col gap-[0.6em]">
          <Heading count={s.under_way.length}>
            <span id="wall-under">Under way</span>
          </Heading>
          {under.length ? (
            <ul className="flex flex-col gap-[0.7em]">
              {under.map((t) => (
                <li key={t.id}>
                  <p className="line-clamp-1 text-[1.25em] font-medium leading-tight">{t.title}</p>
                  <p className="text-[0.85em] text-muted-foreground">
                    <Where t={t} />
                    {t.worker ? ` on ${t.worker}` : ""}
                    {t.state === "blocked" && t.reason ? ` · ${t.reason}` : ""}
                  </p>
                </li>
              ))}
              <More n={s.under_way.length - under.length} />
            </ul>
          ) : (
            <p className="text-[1.1em] text-muted-foreground">Nothing is running.</p>
          )}
          {s.queued > 0 && <p className="font-mono text-[0.9em] text-muted-foreground">{s.queued} queued</p>}
        </section>

        <section aria-labelledby="wall-finished" className="flex flex-col gap-[0.6em]">
          <Heading count={s.finished.length}>
            <span id="wall-finished">Finished in the last {since(s.since, now)}</span>
          </Heading>
          {finished.length ? (
            <ul className="flex flex-col gap-[0.4em]">
              {finished.map((t) => (
                <li key={t.id} className="flex items-baseline gap-[0.6em] text-[1.05em]">
                  <span className={cn("shrink-0 text-[0.8em]", t.state === "done" ? "text-ok" : "text-muted-foreground")}>{t.state === "done" ? "done" : "closed"}</span>
                  <span className="line-clamp-1 min-w-0">{t.title}</span>
                  <span className="ml-auto shrink-0 font-mono text-[0.75em] text-muted-foreground">{since(t.at, now)}</span>
                </li>
              ))}
              <More n={s.finished.length - finished.length} />
            </ul>
          ) : (
            <p className="text-[1.1em] text-muted-foreground">Nothing yet.</p>
          )}
        </section>
      </div>
    </div>
  );
}

export function Wall({ view, now, tz }: { view: WallView; now: number; tz: string }) {
  const iso = new Date(now).toISOString();
  const s = view.standing;
  return (
    <div className="flex h-dvh flex-col gap-[1.6vw] overflow-hidden p-[2.4vw] text-[clamp(13px,1.3vw,34px)]">
      <header className="flex items-baseline justify-between gap-[2em]">
        <p className="flex items-baseline gap-[0.6em] text-[1.1em] font-semibold tracking-tight">
          <RelayMark className="size-[1em] self-center text-primary" />
          relay
          <time dateTime={iso} className="font-mono font-normal text-muted-foreground">
            {dateIn(iso, tz)} {clockIn(iso, tz)}
          </time>
        </p>
        {s && <Meters s={s} meters={view.meters} />}
      </header>

      {view.problem && <p className="rounded-md border border-bad/50 bg-bad/10 px-[1em] py-[0.6em] text-[1.15em]">The board could not be read. {view.problem}</p>}
      {/* while something is on the stage only what stops work keeps its band; the strip under the stage counts the rest */}
      {s && <Problems problems={view.stage ? s.problems.filter((p) => p.severity === "bad") : s.problems} />}

      {view.stage ? (
        <>
          <WallStage items={view.stage.assets.map((a) => ({ id: a.id, title: a.title, version: a.version, kind: a.kind, url: a.url, thumb_url: a.thumb_url, bundle_url: a.bundle_url }))} />
          <footer className="flex flex-wrap items-baseline justify-between gap-x-[2em] gap-y-[0.3em]">
            {/* who changed it last is always named, with its kind (human:, bot:): a note is that actor's words, and a token named like a person still reads as a bot */}
            <p className="basis-full text-[1.2em]">
              {view.stage.stage.note && <span>{view.stage.stage.note} </span>}
              <span className="font-mono text-[0.75em] text-muted-foreground">last changed by {view.stage.stage.by}</span>
            </p>
            {s && <Strip s={s} pendingAssets={view.pendingAssets} />}
          </footer>
        </>
      ) : (
        s && <Status s={s} pendingAssets={view.pendingAssets} now={now} />
      )}
    </div>
  );
}
