"use client";

import { useEffect, useRef, useState } from "react";
import { HAND_KEYS, HAND_LIST_ID, HAND_PRESS, handCommand, handMove, type HandList } from "@/lib/hand-keys";

/** The same key pressed twice inside this long is one press: a bouncing switch must not arm a decision and send it. */
const BOUNCE_MS = 250;

const itemsOf = (list: HandList): HTMLElement[] => Array.from(document.querySelectorAll<HTMLElement>(`#${HAND_LIST_ID[list]} > li`));

const typing = (el: EventTarget | null): boolean => el instanceof HTMLElement && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName));

/**
 * The In hand page's keys (lib/hand-keys.ts, docs/OFFICE.md). A key moves the focus between the cards or presses a
 * button on the focused card by clicking it, so every rule of the button holds: a disabled one does nothing, an
 * approval arms on the first press and sends on the second, and anything that needs words opens its sheet. Nothing
 * is pressed without a card that visibly has the focus. Keys are left alone while a sheet is open or a field has
 * the focus.
 */
export function HandKeys() {
  const [help, setHelp] = useState(false);
  // where the focus was last, in each list: a card that went away, or a trip to the other list, is come back to
  const last = useRef<{ list: HandList; index: Record<HandList, number> }>({ list: "tasks", index: { tasks: -1, assets: -1 } });
  const pressed = useRef<{ key: string; at: number } | null>(null);

  useEffect(() => {
    /** The item that has the focus, itself or through something inside it. */
    const focused = (): { list: HandList; index: number; el: HTMLElement } | null => {
      const active = document.activeElement;
      if (!(active instanceof HTMLElement)) return null;
      for (const list of ["tasks", "assets"] as const) {
        const all = itemsOf(list);
        const index = all.findIndex((el) => el.contains(active));
        if (index >= 0) return { list, index, el: all[index]! };
      }
      return null;
    };
    const focus = (list: HandList, index: number): HTMLElement | null => {
      const el = itemsOf(list)[index];
      if (!el) return null;
      el.tabIndex = -1;
      el.focus({ preventScroll: true });
      el.scrollIntoView({ block: "nearest" });
      last.current.list = list;
      last.current.index[list] = index;
      return el;
    };
    const click = (el: HTMLElement | Document, key: string) => el.querySelector<HTMLButtonElement>(`button[data-hand-key="${key}"]:not(:disabled)`)?.click();

    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || typing(e.target)) return;
      if (e.key === "Escape") return setHelp(false);
      // a sheet is open: its keys are its own
      if (document.querySelector('[role="dialog"]')) return;
      // Enter and Space on a button or a link are that control's
      if ((e.key === "Enter" || e.key === " ") && e.target instanceof HTMLElement && e.target.closest("a, button")) return;
      const command = handCommand(e);
      if (!command) return;
      e.preventDefault();
      const now = focused();
      if (now) {
        last.current.list = now.list;
        last.current.index[now.list] = now.index;
      }
      switch (command.do) {
        case "help":
          return setHelp((h) => !h);
        case "list":
          return void focus(command.list, Math.min(Math.max(last.current.index[command.list], 0), Math.max(itemsOf(command.list).length - 1, 0)));
        case "top":
          return void focus("tasks", 0);
        case "nth": {
          const el = focus(command.list ?? last.current.list, command.n);
          if (el && command.show) click(el, "s");
          return;
        }
        case "move": {
          const list = command.list ?? last.current.list;
          const here = now?.list === list ? now.index : -1;
          const el = focus(list, handMove(itemsOf(list).length, here, command.by, last.current.index[list]));
          if (el && command.show) click(el, "s");
          return;
        }
        case "open":
          return now?.el.querySelector<HTMLAnchorElement>("a[href]")?.click();
        case "clear":
          return click(document, "0");
        case "press": {
          if (!now || HAND_PRESS[command.key].list !== now.list) return;
          const before = pressed.current;
          pressed.current = { key: command.key, at: e.timeStamp };
          if (before && before.key === command.key && e.timeStamp - before.at < BOUNCE_MS) return;
          return click(now.el, command.key);
        }
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  return (
    <>
      <p className="hidden pb-6 text-xs text-muted-foreground [@media(hover:hover)]:block">
        Press <kbd className="rounded border bg-muted px-1 font-mono">?</kbd> for the keys.
      </p>
      {help && (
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
