"use client";

import { useEffect, useRef, useState } from "react";

export interface StageItem {
  id: string;
  title: string;
  version: number;
  kind: string;
  url: string | null;
  thumb_url: string | null;
  /** For an HTML asset: its bundle's entry. */
  bundle_url: string | null;
}

/** A signed view URL is kept this long before the page's newer one replaces it: under the hour the site signs it for. */
const KEEP_MS = 45 * 60_000;

const keyOf = (i: StageItem): string => `${i.id}:${i.version}`;

/**
 * The staged assets, as large as the screen allows. The wall re-renders every 20 seconds and each render signs new
 * view URLs; swapping them in would reload every image and restart every video, so an asset keeps the URL it was
 * first drawn with until that URL is close to running out.
 */
export function WallStage({ items }: { items: StageItem[] }) {
  const [kept, setKept] = useState(() => new Map(items.map((i) => [keyOf(i), { item: i, at: Date.now() }])));
  // every render's items carry freshly signed URLs: the newest are kept here for when a kept one is due to be replaced
  const latest = useRef(items);
  useEffect(() => {
    latest.current = items;
  }, [items]);
  const signature = items.map(keyOf).join("|");
  useEffect(() => {
    const settle = () =>
      setKept((prev) => {
        const next = new Map<string, { item: StageItem; at: number }>();
        let changed = prev.size !== latest.current.length;
        for (const i of latest.current) {
          const hit = prev.get(keyOf(i));
          const keep = hit && Date.now() - hit.at < KEEP_MS;
          if (!keep) changed = true;
          next.set(keyOf(i), keep ? hit : { item: i, at: Date.now() });
        }
        return changed ? next : prev;
      });
    settle();
    const id = setInterval(settle, 60_000);
    return () => clearInterval(id);
    // which assets are up decides when this starts over; their newer URLs are read from the ref
  }, [signature]);

  const shown = items.map((i) => kept.get(keyOf(i))?.item ?? i);
  const cols = shown.length === 1 ? "grid-cols-1" : "grid-cols-2";
  return (
    <ul className={`grid min-h-0 flex-1 gap-[1.2vw] ${cols} ${shown.length > 2 ? "grid-rows-2" : "grid-rows-1"}`}>
      {shown.map((a) => (
        <li key={keyOf(a)} className="relative flex min-h-0 min-w-0 items-center justify-center overflow-hidden rounded-md border bg-black/90">
          {a.kind === "video" && a.url ? (
            <video src={a.url} poster={a.thumb_url ?? undefined} autoPlay muted loop playsInline className="size-full object-contain" />
          ) : a.kind === "image" && a.url ? (
            // eslint-disable-next-line @next/next/no-img-element -- signed, short-lived URL
            <img src={a.url} alt={a.title} className="size-full object-contain" />
          ) : a.kind === "html" && (a.bundle_url ?? a.url) ? (
            // scripts run in an opaque origin, as on the asset's own page: nothing inside reaches this app
            <iframe src={(a.bundle_url ?? a.url)!} title={a.title} sandbox="allow-scripts" referrerPolicy="no-referrer" className="size-full bg-white" />
          ) : a.kind === "pdf" && a.url ? (
            // the browser's own viewer, as on the asset's page (a sandboxed frame does not get one)
            <iframe src={a.url} title={a.title} referrerPolicy="no-referrer" className="size-full bg-white" />
          ) : a.thumb_url ? (
            // eslint-disable-next-line @next/next/no-img-element -- signed, short-lived URL
            <img src={a.thumb_url} alt={a.title} className="size-full object-contain" />
          ) : (
            <span className="px-[2vw] text-center text-[1.4em] text-white/70">No picture of this {a.kind}; open it on its page.</span>
          )}
          <span className="absolute bottom-0 left-0 max-w-full truncate rounded-tr-md bg-black/70 px-[0.8em] py-[0.3em] text-[0.95em] text-white">
            {a.title} <span className="font-mono text-white/60">v{a.version}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}
