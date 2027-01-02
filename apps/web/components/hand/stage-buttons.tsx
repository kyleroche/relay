"use client";

import { Check, MonitorUp, MonitorX, Plus } from "lucide-react";
import { useState, useTransition } from "react";
import { clearWallAction, showOnWallAction, type WallResult } from "@/app/wall/actions";
import { Button } from "@/components/ui/button";

function useWall() {
  const [pending, start] = useTransition();
  const [message, setMessage] = useState<string | null>(null);
  const run = (action: () => Promise<WallResult>) =>
    start(async () => {
      const r = await action();
      setMessage(r.ok ? null : (r.message ?? "That did not work."));
    });
  return { pending, message, run };
}

const Problem = ({ message }: { message: string | null }) =>
  message ? (
    <p role="alert" className="text-xs text-bad">
      {message}
    </p>
  ) : null;

/** One asset's buttons on the wall's remote: show it alone, or beside what is up while there is room. */
export function StageButtons({ id, title, onWall, canAdd }: { id: string; title: string; onWall: boolean; canAdd: boolean }) {
  const { pending, message, run } = useWall();
  if (onWall)
    return (
      <p className="flex h-10 items-center gap-1.5 text-xs font-medium text-ok">
        <Check className="size-3.5" aria-hidden="true" /> On the wall
      </p>
    );
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex gap-1.5">
        <Button size="lg" data-hand-key="s" className="flex-1 px-3" disabled={pending} onClick={() => run(() => showOnWallAction(id, "replace"))} aria-label={`Show ${title} on the wall`}>
          <MonitorUp aria-hidden="true" /> Show
        </Button>
        {canAdd && (
          <Button size="lg" variant="outline" data-hand-key="d" className="px-3" disabled={pending} onClick={() => run(() => showOnWallAction(id, "add"))} aria-label={`Add ${title} beside what is on the wall`}>
            <Plus aria-hidden="true" /> Add
          </Button>
        )}
      </div>
      <Problem message={message} />
    </div>
  );
}

/** Back to the status. */
export function ClearWallButton() {
  const { pending, message, run } = useWall();
  return (
    <div className="flex flex-col items-end gap-1.5">
      <Button size="lg" variant="outline" data-hand-key="0" disabled={pending} onClick={() => run(clearWallAction)}>
        <MonitorX aria-hidden="true" /> Clear wall
      </Button>
      <Problem message={message} />
    </div>
  );
}
