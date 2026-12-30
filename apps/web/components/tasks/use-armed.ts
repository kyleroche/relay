"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/** How long a two-step button stays armed before it goes back to its first step. */
export const ARMED_MS = 6_000;

/**
 * The state of a two-step button: the first press arms it, the second sends. It disarms when the focus moves, to
 * anything, anywhere on the page: the button's own blur covers a click or a Tab away, and the `focusin` listener
 * covers a button armed without ever having the focus, by a key of the In hand page, when the focus goes to another
 * card. Since a tap on a touch screen moves no focus at all, it also disarms by itself after a few seconds: a
 * decision armed on a tablet and then left alone must not still be one stray tap from sending a minute later.
 */
export function useArmed(ms: number = ARMED_MS): [armed: boolean, arm: () => void, disarm: () => void, hold: () => void] {
  const [armed, setArmed] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const held = useRef(false);
  const disarm = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    held.current = false;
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
    held.current = true;
  }, []);
  useEffect(() => {
    if (!armed) return;
    const moved = () => {
      if (!held.current) disarm();
    };
    document.addEventListener("focusin", moved);
    return () => document.removeEventListener("focusin", moved);
  }, [armed, disarm]);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  return [armed, arm, disarm, hold];
}

/** For a two-step button's `onKeyDown`: Enter held down on it must not arm it and then send, so a repeat is dropped. */
export const noRepeat = (e: { repeat: boolean; preventDefault: () => void }): void => {
  if (e.repeat) e.preventDefault();
};
