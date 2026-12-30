/**
 * The keys of the In hand page (`/hand`, docs/OFFICE.md): which key does what, pure, so the page's listener
 * (`components/hand/hand-keys.tsx`), its help panel and the tests read one table. A key only ever moves the focus or
 * presses a button the page already shows on the focused card, so it can do nothing a tap could not, and a decision
 * that takes two taps takes two presses. They work from any keyboard, and from a macro pad that sends keys.
 */

export type HandList = "tasks" | "assets";

/**
 * The lists the keys move through: the `<ul>` with this id holds one `<li>` per item. It is here, not beside the
 * listener, because the server component that draws the lists reads it, and a value exported from a client file is
 * not readable there.
 */
export const HAND_LIST_ID: Record<HandList, string> = { tasks: "hand-tasks", assets: "hand-assets" };

/** The buttons a key can press on the focused item, by the `data-hand-key` each button carries. */
export const HAND_PRESS = {
  a: { list: "tasks", does: "Approve: merge, approve the plan, mark as read or approve outputs. Two presses" },
  c: { list: "tasks", does: "Request changes: opens the note" },
  r: { list: "tasks", does: "Release a held task or accept a request. Two presses" },
  q: { list: "tasks", does: "Requeue: opens the sheet" },
  x: { list: "tasks", does: "Close: opens the sheet" },
  s: { list: "assets", does: "Show the asset on the wall alone" },
  d: { list: "assets", does: "Add the asset beside what is on the wall" },
} as const satisfies Record<string, { list: HandList; does: string }>;

export type HandPressKey = keyof typeof HAND_PRESS;

export type HandCommand =
  /** Move the focus by one in the list that has it, or in `list`; `show` also puts the asset it lands on on the wall. */
  | { do: "move"; by: 1 | -1; list?: HandList; show?: boolean }
  /** Focus the nth item, from 0. */
  | { do: "nth"; n: number; list?: HandList; show?: boolean }
  | { do: "list"; list: HandList }
  | { do: "top" }
  | { do: "open" }
  | { do: "press"; key: HandPressKey }
  | { do: "clear" }
  | { do: "help" };

export interface KeyStroke {
  key: string;
  code?: string;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  repeat?: boolean;
}

/** How many items the digit keys reach. */
export const HAND_DIGITS = 6;

/**
 * What a keystroke asks for, or null when it is not one of the page's keys. A chord with Ctrl, Cmd or Alt is the
 * browser's or the system's. A key held down repeats only a plain move: nothing that presses a button or changes
 * the wall fires from a held key.
 */
export function handCommand(e: KeyStroke): HandCommand | null {
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  const digit = /^Digit([1-9])$/.exec(e.code ?? "")?.[1] ?? (/^[1-9]$/.test(e.key) ? e.key : undefined);
  const command = ((): HandCommand | null => {
    if (e.shiftKey && digit) return Number(digit) <= HAND_DIGITS ? { do: "nth", n: Number(digit) - 1, list: "assets", show: true } : null;
    if (e.key === "?") return { do: "help" };
    if (e.shiftKey) return null;
    if (digit) return Number(digit) <= HAND_DIGITS ? { do: "nth", n: Number(digit) - 1 } : null;
    switch (e.key) {
      case "j":
      case "ArrowDown":
        return { do: "move", by: 1 };
      case "k":
      case "ArrowUp":
        return { do: "move", by: -1 };
      case "]":
        return { do: "move", by: 1, list: "assets" };
      case "[":
        return { do: "move", by: -1, list: "assets" };
      case ".":
        return { do: "move", by: 1, list: "assets", show: true };
      case ",":
        return { do: "move", by: -1, list: "assets", show: true };
      case "h":
        return { do: "list", list: "tasks" };
      case "l":
        return { do: "list", list: "assets" };
      case "g":
        return { do: "top" };
      case "Enter":
        return { do: "open" };
      case "0":
        return { do: "clear" };
      default:
        return e.key in HAND_PRESS ? { do: "press", key: e.key as HandPressKey } : null;
    }
  })();
  if (!command || !e.repeat) return command;
  return command.do === "move" && !command.show ? command : null;
}

/** Where a move lands: `from` is the focused index, or -1 with `lost` the index the focus was last at. */
export function handMove(count: number, from: number, by: 1 | -1, lost: number = -1): number {
  if (count === 0) return -1;
  // the focused item went away (a decision was made): "next" is what took its place
  const to = from >= 0 ? from + by : lost < 0 ? (by === 1 ? 0 : count - 1) : by === 1 ? lost : lost - 1;
  return Math.min(Math.max(to, 0), count - 1);
}

/** The keys as the help panel and the docs list them. */
export const HAND_KEYS: ReadonlyArray<{ keys: readonly string[]; does: string }> = [
  { keys: ["J", "K"], does: "Next, previous in the list that has the focus (the arrow keys too)" },
  { keys: ["1", "…", "6"], does: "Focus that item in the list" },
  { keys: ["H", "L"], does: "The task list, the wall's remote" },
  { keys: ["G"], does: "Top of the task list" },
  { keys: ["Enter"], does: "Open the focused task or asset" },
  ...(Object.entries(HAND_PRESS) as Array<[string, { does: string }]>).map(([key, v]) => ({ keys: [key.toUpperCase()], does: v.does })),
  { keys: ["0"], does: "Clear the wall" },
  { keys: ["[", "]"], does: "Previous, next asset" },
  { keys: [",", "."], does: "Previous, next asset, shown on the wall" },
  { keys: ["Shift", "1", "…", "6"], does: "Show that asset on the wall alone" },
  { keys: ["?"], does: "Show or hide these keys" },
];
