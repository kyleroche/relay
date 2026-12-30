"use client";

import { ShieldCheck } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { releaseTaskAction, type TaskActionResult } from "@/app/tasks/actions";
import { noRepeat, useArmed } from "@/components/tasks/use-armed";
import { Button } from "@/components/ui/button";

/**
 * "Release": lift the injection gate's hold on a task, or, worded "Accept request", accept a request someone who is
 * not an operator made. Two steps, like Approve (one click arms it, the second sends), because the person is vouching
 * for text the gate flagged or someone else asked for: the release covers the text as it stands, and anything added
 * later is graded again. The same core call as `relay_task_release`, `POST /api/v1/tasks/{id}/release` and
 * `relay task release`. Renders into the Held card's flex-wrap row beside Requeue; the outcome takes a full-width line
 * under them.
 */
export function ReleaseAction({ taskId, canWrite, request = false, size = "default" }: { taskId: string; canWrite: boolean; request?: boolean; size?: "default" | "sm" | "lg" }) {
  const router = useRouter();
  const [result, setResult] = useState<TaskActionResult | null>(null);
  const [confirm, arm, disarm, hold] = useArmed();
  const [pending, start] = useTransition();

  const release = () => {
    if (pending) return;
    if (!confirm) {
      arm();
      return;
    }
    hold();
    start(async () => {
      const r = await releaseTaskAction(taskId);
      setResult(r);
      disarm();
      router.refresh();
    });
  };

  return (
    <>
      <Button size={size} variant="outline" data-hand-key="r" onClick={release} disabled={!canWrite || pending} onBlur={disarm} onKeyDown={noRepeat} aria-label={confirm ? `Confirm: ${request ? "accept this request and send it" : "release this task"} to the queue` : request ? "Accept request" : "Release"}>
        <ShieldCheck className="size-3.5" aria-hidden="true" />
        {pending ? (request ? "Accepting…" : "Releasing…") : confirm ? (request ? "Accept now" : "Release now") : request ? "Accept request" : "Release"}
      </Button>
      {confirm && !pending && <span className="text-xs text-muted-foreground">Press again: the task goes back to the queue with its text as it stands; text added later is graded again.</span>}
      {result && (
        <p role={result.ok ? "status" : "alert"} className={result.ok ? "basis-full text-xs text-ok" : "basis-full text-xs text-destructive"}>
          {result.ok ? `${request ? "Accepted" : "Released"}; the task is ${result.state}.` : result.message}
        </p>
      )}
    </>
  );
}
