import Link from "next/link";
import { board } from "@relay/core";
import { Alert } from "@/components/alert";
import { Thumb } from "@/components/assets/asset-card";
import { AssetStatusBadge } from "@/components/assets/status-badge";
import { TaskCard } from "@/components/board/board";
import { DemoNotice } from "@/components/demo-notice";
import { FleetProblems } from "@/components/fleet-problems";
import { HandKeys } from "@/components/hand/hand-keys";
import { ClearWallButton, StageButtons } from "@/components/hand/stage-buttons";
import { siteSettles } from "@/lib/board";
import type { HandView } from "@/lib/hand";
import { HAND_LIST_ID } from "@/lib/hand-keys";
import { cn } from "@/lib/utils";

/**
 * relay on the device in your hand (DESIGN.md, "In hand"): one column of what waits for a person, in the order to act
 * on it, each task the board's own card with its decisions as large buttons; beside it (under it on a
 * narrow screen) the remote for the wall. The wall shows; this page decides. `HandKeys` gives it keys, for a
 * keyboard or a macro pad.
 */

/**
 * The ring on the card that has the focus, itself or through a button inside it: the card the keys act on
 * (components/hand/hand-keys.tsx), so the ring and the target are one thing.
 */
const KEY_FOCUS = "[&>li]:scroll-my-20 [&>li]:outline-hidden [&>li:focus-within]:ring-2 [&>li:focus-within]:ring-ring";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** An asset's title in a sentence of relay's own: one short line in quotes, since an agent or a person wrote it. */
const quoted = (title: string): string => `"${board.oneLine(title, 60)}"`;

function WallRemote({ view }: { view: HandView }) {
  const onWall = new Set(view.staged.map((a) => a.id));
  return (
    <section aria-labelledby="hand-wall" className="flex flex-col gap-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id="hand-wall" className="scroll-mt-24 text-sm font-medium">
            Wall
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {view.staged.length === 0
              ? "The wall shows the status. Show an asset to put it up."
              : `On the wall: ${view.staged.map((a) => quoted(a.title)).join(", ")}.`}
          </p>
        </div>
        {view.staged.length > 0 && <ClearWallButton />}
      </div>
      {view.assetsProblem ? (
        <Alert tone="bad">The assets could not be read. Reload the page; if it stays, the site&apos;s database is what to look at.</Alert>
      ) : view.assets.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          No assets yet. A task&apos;s outputs and uploads appear in <Link href="/assets" className="underline underline-offset-2">Assets</Link>.
        </p>
      ) : (
        <ul id={HAND_LIST_ID.assets} className={cn("grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-2", KEY_FOCUS)}>
          {view.assets.map((a) => (
            <li key={a.id} className="flex flex-col gap-2 rounded-md border bg-card p-2">
              <Link href={`/assets/${a.id}`} aria-label={`${a.title}, ${a.status}`} className="flex flex-1 flex-col gap-2 hover:text-primary">
                <Thumb asset={a} className="aspect-[16/10] w-full rounded" />
                <span className="line-clamp-2 min-h-8 text-xs font-medium leading-4">{a.title}</span>
                {a.status === "pending" && <AssetStatusBadge status={a.status} className="self-start" />}
              </Link>
              <StageButtons id={a.id} title={a.title} onWall={onWall.has(a.id)} canAdd={view.canAdd} />
            </li>
          ))}
        </ul>
      )}
      <Link href="/assets" className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground">
        Every asset, in Assets →
      </Link>
    </section>
  );
}

export function Hand({ view, now, canWrite }: { view: HandView; now: number; canWrite: boolean }) {
  const servedLanes = board.servedLanes([...view.workers]);
  return (
    <>
      <section className="py-6">
        <h1 className="text-2xl font-semibold tracking-tight">In hand</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          What waits for you, in the order to act on it, and{" "}
          <a href="#hand-wall" className="underline underline-offset-2 hover:text-foreground">
            the remote for the wall
          </a>
          .
          {!view.problem && (
            <>
              {" "}
              <Link href="/" className="underline underline-offset-2 hover:text-foreground">
                {plural(view.underWay, "task")} under way, {view.queued} queued
              </Link>
              {" · "}
              <Link href="/workers" className="underline underline-offset-2 hover:text-foreground">
                {plural(view.up, "worker")} up
              </Link>
            </>
          )}
        </p>
        {!canWrite && <DemoNotice className="mt-3" />}
      </section>
      {view.problem && (
        <Alert tone="bad" className="mb-4">
          The board could not be read. {view.problem}
        </Alert>
      )}
      <FleetProblems problems={view.problems} className="mb-4" />
      <div className="grid gap-8 pb-10 lg:grid-cols-[minmax(0,1fr)_24rem]">
        <section aria-labelledby="hand-waiting" className="min-w-0">
          <h2 id="hand-waiting" className="flex items-baseline gap-2 text-sm font-medium">
            Waiting for you <span className="font-mono tabular-nums text-warn">{view.waiting.length || ""}</span>
          </h2>
          {view.waiting.length === 0 ? (
            !view.problem && <p className="mt-3 text-lg text-muted-foreground">Nothing waits for you.</p>
          ) : (
            <ul id={HAND_LIST_ID.tasks} className={cn("mt-3 flex flex-col gap-3", KEY_FOCUS)}>
              {view.waiting.map(({ task, ask }) => (
                <TaskCard key={task.id} t={task} now={now} workers={view.workers} canWrite={canWrite} settles={!view.reach || siteSettles(view.reach, task)} servedLanes={servedLanes} lead={board.askLine(ask, task.requester)} size="lg" />
              ))}
            </ul>
          )}
        </section>
        <WallRemote view={view} />
      </div>
      <HandKeys />
    </>
  );
}
