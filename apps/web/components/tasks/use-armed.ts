"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/** How long a two-step button stays armed before it goes back to its first step. */
export const ARMED_MS = 6_000;

/**
 * The state of a two-step button: the first press arms it, the second sends. It disarms when focus leaves it and,
 * since a tap on a touch screen gives a button no focus to lose, by itself after a few seconds: a decision armed on a
 * tablet and then left alone must not still be one stray tap from sending a minute later.
 */
export function useArmed(ms: number = ARMED_MS): [armed: boolean, arm: () => void, disarm: () => void, hold: () => void] {
  const [armed, setArmed] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const disarm = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setArmed(false);
  }, []);
  const arm = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      setArmed(false);
    }, ms);
    setArmed(true);
  }, [ms]);
  /** The second press: stay armed, with no timer, until the caller disarms when its call has answered. */
  const hold = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  return [armed, arm, disarm, hold];
}
