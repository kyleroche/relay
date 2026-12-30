"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

/**
 * Redraws the wall the moment its stage changes. The page knows the stage it drew (`at`, when that stage went up);
 * every few seconds this asks the site what is up now, one small read of one row, and refreshes the page when the
 * answer is another one. Quiet while the tab is hidden.
 */
export function StageWatch({ at, ms = 4000 }: { at: string | null; ms?: number }) {
  const router = useRouter();
  useEffect(() => {
    let stopped = false;
    const look = async () => {
      if (document.visibilityState !== "visible") return;
      try {
        const res = await fetch("/api/wall", { cache: "no-store" });
        if (!res.ok || stopped) return;
        const now = ((await res.json()) as { stage: string | null }).stage;
        if (now !== at) router.refresh();
      } catch {
        /* the next look tries again */
      }
    };
    const id = setInterval(look, ms);
    return () => {
      stopped = true;
      clearInterval(id);
    };
  }, [router, at, ms]);
  return null;
}
