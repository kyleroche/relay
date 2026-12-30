/**
 * The keys of the In hand page (`/hand`, docs/OFFICE.md): which key does what, pure, so the page's listener
 * (`components/hand/hand-keys.tsx`), its help panel and the tests read one table. A key only ever moves the focus or
 * clicks a button the page already shows, so no action is reached except through a rendered, enabled button, and a
 * decision that takes two taps takes two presses. Keys are matched by the character they type, so they follow the
 * keyboard's layout; a layout that cannot type one of them without Shift or AltGr still can use it.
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

/** The `data-hand-key` of the remote's Show and Clear wall buttons, which the wall keys press. */
export const SHOW_KEY = "s" satisfies HandPressKey;
export const CLEAR_KEY = "0";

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

const slot = (digit: string): number | null => (Number(digit) >= 1 && Number(digit) <= HAND_DIGITS ? Number(digit) - 1 : null);

/** The punctuation keys. Some layouts type them only with Shift or AltGr, so those two are not held against them. */
function punctuation(key: string): HandCommand | null {
  switch (key) {
    case "?":
      return { do: "help" };
    case "]":
      return { do: "move", by: 1, list: "assets" };
    case "[":
      return { do: "move", by: -1, list: "assets" };
    case ".":
      return { do: "move", by: 1, list: "assets", show: true };
    case ",":
      return { do: "move", by: -1, list: "assets", show: true };
    default:
      return null;
  }
}

function plain(e: KeyStroke): HandCommand | null {
  // Cmd and Ctrl chords are the browser's. Ctrl with Alt is how Windows reports AltGr.
  if (e.metaKey || (e.ctrlKey && !e.altKey)) return null;
  const mark = punctuation(e.key);
  if (mark) return mark;
  if (e.altKey) return null;
  // A digit as typed moves the focus, whatever it took to type it (Shift, on AZERTY). Shift with a digit key that
  // types something else shows that asset.
  if (/^[0-9]$/.test(e.key)) {
    if (e.key === "0") return { do: "clear" };
    const n = slot(e.key);
    return n === null ? null : { do: "nth", n };
  }
  if (e.shiftKey) {
    const n = slot(/^Digit([1-9])$/.exec(e.code ?? "")?.[1] ?? "");
    return n === null ? null : { do: "nth", n, list: "assets", show: true };
  }
  // Caps Lock types "A" with no Shift: the letter is the key
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  switch (key) {
    case "j":
    case "ArrowDown":
      return { do: "move", by: 1 };
    case "k":
    case "ArrowUp":
      return { do: "move", by: -1 };
    case "h":
      return { do: "list", list: "tasks" };
    case "l":
      return { do: "list", list: "assets" };
    case "g":
      return { do: "top" };
    case "Enter":
      return { do: "open" };
    default:
      return Object.hasOwn(HAND_PRESS, key) ? { do: "press", key: key as HandPressKey } : null;
  }
}

/** Whether a command only moves the focus: the one kind a held key may repeat. */
export const isPlainMove = (c: HandCommand): boolean => c.do === "move" && !c.show;

/**
 * What a keystroke asks for, or null when it is not one of the page's keys. A key held down repeats only a plain
 * move: nothing that presses a button or changes the wall fires from a held key.
 */
export function handCommand(e: KeyStroke): HandCommand | null {
  const command = plain(e);
  return command && e.repeat && !isPlainMove(command) ? null : command;
}

/** The same key pressed twice inside this long is one press: a bouncing switch must not arm a decision and send it. */
export const BOUNCE_MS = 250;

/**
 * One physical press, one command. A key counts again only after it came up, which does not depend on the browser
 * marking a repeat as one, and not within `BOUNCE_MS` of its last press, which covers a switch that chatters. Plain
 * moves do not pass through it.
 */
export function pressGate(): { down: (key: string, at: number) => boolean; up: (key: string) => void; reset: () => void; bounced: (key: string, at: number) => boolean } {
  const held = new Set<string>();
  let last: { key: string; at: number } | null = null;
  const bounced = (key: string, at: number) => last !== null && last.key === key && at - last.at < BOUNCE_MS;
  return {
    down(key, at) {
      const ok = !held.has(key) && !bounced(key, at);
      held.add(key);
      last = { key, at };
      return ok;
    },
    up: (key) => void held.delete(key),
    reset: () => held.clear(),
    bounced,
  };
}

/**
 * Where a move lands. `from` is the index to step from, or -1 when nothing in the list has or had the focus; `lost`
 * is the index of a focused item that went away (a decision was made), where "next" is what took its place.
 */
export function handMove(count: number, from: number, by: 1 | -1, lost: number = -1): number {
  if (count === 0) return -1;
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
  { keys: [CLEAR_KEY], does: "Clear the wall" },
  { keys: ["[", "]"], does: "Previous, next asset" },
  { keys: [",", "."], does: "Previous, next asset, shown on the wall" },
  { keys: ["Shift", "1", "…", "6"], does: "Show that asset on the wall alone" },
  { keys: ["?"], does: "Show or hide these keys" },
];
