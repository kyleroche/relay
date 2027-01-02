"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { CLEAR_KEY, HAND_KEYS, HAND_LIST_ID, HAND_PRESS, SHOW_KEY, handCommand, handMove, isPlainMove, pressGate, type HandList } from "@/lib/hand-keys";

const LISTS = ["tasks", "assets"] as const;
const STORED = "relay.hand.keys";

const itemsOf = (list: HandList): HTMLElement[] => Array.from(document.querySelectorAll<HTMLElement>(`#${HAND_LIST_ID[list]} > li`));

const typing = (el: EventTarget | null): boolean => el instanceof HTMLElement && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName));

/**
 * The In hand page's keys (lib/hand-keys.ts, docs/OFFICE.md). A key moves the focus between the cards, or clicks a
 * button the page shows: one on the card that has the focus, or, for the wall's own keys, the remote's Show and
 * Clear wall. It never calls an action itself, so every rule of the button holds: a disabled one does nothing, an
 * approval arms on the first press and sends on the second, and anything that needs words opens its sheet. The card
 * a key acts on is the one with the ring (`focus-within` in hand.tsx), by construction. Keys are left alone while a
 * sheet or a menu is open or a field has the focus, and they can be turned off, which the browser remembers.
 */
export function HandKeys() {
  const [help, setHelp] = useState(false);
  const [on, setOn] = useState(true);
  // the card the focus was last on, in each list: it is come back to after a trip to the other list, and when it
  // went away (a decision was made) the card that took its place is next
  const last = useRef<{ list: HandList; el: Record<HandList, HTMLElement | null>; index: Record<HandList, number> }>({ list: "tasks", el: { tasks: null, assets: null }, index: { tasks: -1, assets: -1 } });
  const gate = useRef(pressGate());

  useEffect(() => {
    try {
      if (window.localStorage.getItem(STORED) === "off") setOn(false);
    } catch {
      // no storage: the keys stay on for this visit
    }
  }, []);
  const turn = (to: boolean) => {
    setOn(to);
    setHelp(false);
    try {
      window.localStorage.setItem(STORED, to ? "on" : "off");
    } catch {
      // not remembered, then
    }
  };

  useEffect(() => {
    if (!on) return;
    const { current: was } = last;
    const { current: once } = gate;
    /** The card that has the focus, itself or through something inside it. */
    const focused = (): { list: HandList; index: number; el: HTMLElement } | null => {
      const active = document.activeElement;
      if (!(active instanceof HTMLElement)) return null;
      for (const list of LISTS) {
        const all = itemsOf(list);
        const index = all.findIndex((el) => el.contains(active));
        if (index >= 0) return { list, index, el: all[index]! };
      }
      return null;
    };
    const remember = (list: HandList, index: number, el: HTMLElement) => {
      was.list = list;
      was.index[list] = index;
      was.el[list] = el;
    };
    const focus = (list: HandList, index: number): HTMLElement | null => {
      const el = itemsOf(list)[index];
      if (!el) return null;
      el.tabIndex = -1;
      el.focus({ preventScroll: true });
      el.scrollIntoView({ block: "nearest" });
      remember(list, index, el);
      return el;
    };
    const click = (root: HTMLElement | Document, key: string): boolean => {
      const button = root.querySelector<HTMLButtonElement>(`button[data-hand-key="${key}"]:not(:disabled)`);
      button?.click();
      return Boolean(button);
    };
    /** A step in `list`: from the card that has or last had the focus there, or to what took a vanished card's place. */
    const step = (list: HandList, by: 1 | -1, now: ReturnType<typeof focused>): HTMLElement | null => {
      const all = itemsOf(list);
      const kept = was.el[list];
      const from = now?.list === list ? now.index : kept?.isConnected ? all.indexOf(kept) : -1;
      const lost = kept && !kept.isConnected ? was.index[list] : -1;
      return focus(list, handMove(all.length, from, by, lost));
    };

    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      // the second edge of a bouncing switch: not a press, and not a character for the note its first edge opened
      if (once.bounced(e.key, e.timeStamp)) return e.preventDefault();
      if (typing(e.target)) return;
      if (e.key === "Escape") return setHelp(false);
      // a sheet or a menu is open: its keys are its own
      if (document.querySelector('[role="dialog"], [role="menu"]')) return;
      // Enter and Space on a button or a link are that control's
      if ((e.key === "Enter" || e.key === " ") && e.target instanceof HTMLElement && e.target.closest("a, button")) return;
      const command = handCommand(e);
      if (!command) return;
      if (!isPlainMove(command) && !once.down(e.key, e.timeStamp)) return e.preventDefault();
      const now = focused();
      if (now) remember(now.list, now.index, now.el);
      // a list with nothing in it is not where the keys start
      const here = (): HandList => (itemsOf(was.list).length > 0 ? was.list : was.list === "tasks" ? "assets" : "tasks");
      const done = ((): boolean => {
        switch (command.do) {
          case "help":
            setHelp((h) => !h);
            return true;
          case "list": {
            const kept = was.el[command.list];
            const all = itemsOf(command.list);
            return Boolean(focus(command.list, kept?.isConnected ? all.indexOf(kept) : Math.min(Math.max(was.index[command.list], 0), all.length - 1)));
          }
          case "top":
            return Boolean(focus("tasks", 0));
          case "nth": {
            const el = focus(command.list ?? here(), command.n);
            if (el && command.show) click(el, SHOW_KEY);
            return Boolean(el);
          }
          case "move": {
            const el = step(command.list ?? here(), command.by, now);
            if (el && command.show) click(el, SHOW_KEY);
            return Boolean(el);
          }
          case "open": {
            const link = now?.el.querySelector<HTMLAnchorElement>("a[href]");
            link?.click();
            return Boolean(link);
          }
          case "clear":
            return click(document, CLEAR_KEY);
          case "press":
            return Boolean(now) && HAND_PRESS[command.key].list === now!.list && click(now!.el, command.key);
        }
      })();
      // a key that did nothing stays the browser's: an arrow still scrolls a page with nothing to move through
      if (done) e.preventDefault();
    };
    const onUp = (e: KeyboardEvent) => once.up(e.key);
    const onLeave = () => once.reset();
    document.addEventListener("keydown", onKey);
    document.addEventListener("keyup", onUp);
    window.addEventListener("blur", onLeave);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("keyup", onUp);
      window.removeEventListener("blur", onLeave);
    };
  }, [on]);

  return (
    <>
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 pb-6 text-xs text-muted-foreground">
        {on ? (
          <>
            <span>
              This page has keys. Press <kbd className="rounded border bg-muted px-1 font-mono">?</kbd> for the list.
            </span>
            <Button variant="link" size="sm" className="h-auto p-0 text-xs text-muted-foreground" onClick={() => turn(false)}>
              Turn the keys off
            </Button>
          </>
        ) : (
          <>
            <span>The keys are off.</span>
            <Button variant="link" size="sm" className="h-auto p-0 text-xs text-muted-foreground" onClick={() => turn(true)}>
              Turn the keys on
            </Button>
          </>
        )}
      </p>
      {on && help && (
        <aside aria-label="Keys" className="fixed bottom-4 right-4 z-40 max-h-[80vh] w-[22rem] max-w-[calc(100vw-2rem)] overflow-y-auto rounded-lg border bg-popover p-4 text-popover-foreground shadow-lg">
          <h2 className="text-sm font-medium">Keys</h2>
          <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-xs">
            {HAND_KEYS.map((k) => (
              <div key={k.keys.join(" ")} className="contents">
                <dt className="flex items-start gap-1 whitespace-nowrap font-mono">
                  {k.keys.map((key, i) => (key === "…" ? <span key={i}>…</span> : <kbd key={i} className="rounded border bg-muted px-1">{key}</kbd>))}
                </dt>
                <dd className="text-muted-foreground">{k.does}</dd>
              </div>
            ))}
          </dl>
        </aside>
      )}
    </>
  );
}
