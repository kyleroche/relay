"use client";

import { MonitorUp, MonitorX } from "lucide-react";
import { useState, useTransition } from "react";
import { clearWallAction, showOnWallAction, type WallResult } from "@/app/wall/actions";
import { Button } from "@/components/ui/button";

/**
 * Put this asset on the wall (the screen across the room, `/wall`), from the device in hand. "Show on wall" shows it
 * alone; "Add beside" keeps what is up, for comparing variants; "Clear wall" returns the wall to the status.
 */
export function WallControls({ id, onWall, others }: { id: string; onWall: boolean; others: number }) {
  const [pending, start] = useTransition();
  const [message, setMessage] = useState<string | null>(null);
  const run = (action: () => Promise<WallResult>) =>
    start(async () => {
      const r = await action();
      setMessage(r.ok ? null : (r.message ?? "That did not work."));
    });
  return (
    <div className="flex flex-col gap-2 rounded-md border bg-card p-3">
      <p className="text-sm font-medium">Wall</p>
      <p className="text-xs text-muted-foreground">{onWall ? (others ? `On the wall with ${others} other${others === 1 ? "" : "s"}.` : "On the wall now.") : others ? `The wall shows ${others} other asset${others === 1 ? "" : "s"}.` : "The wall shows the status."}</p>
      <div className="flex flex-wrap gap-2">
        {!onWall && (
          <Button size="sm" disabled={pending} onClick={() => run(() => showOnWallAction(id, "replace"))}>
            <MonitorUp aria-hidden="true" /> Show on wall
          </Button>
        )}
        {!onWall && others > 0 && (
          <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => showOnWallAction(id, "add"))}>
            Add beside
          </Button>
        )}
        {(onWall || others > 0) && (
          <Button size="sm" variant="outline" disabled={pending} onClick={() => run(clearWallAction)}>
            <MonitorX aria-hidden="true" /> Clear wall
          </Button>
        )}
      </div>
      {message && (
        <p role="alert" className="text-xs text-bad">
          {message}
        </p>
      )}
    </div>
  );
}
