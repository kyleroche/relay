"use client";

import { usePathname } from "next/navigation";

/** The pages that fill the screen by themselves: no header, no footer, no column. */
const BARE = new Set(["/wall"]);

/**
 * The site's frame around a page: header, the centered column, footer. A bare page (the wall, which is a screen
 * across the room and nothing to navigate) gets the whole viewport instead.
 */
export function Chrome({ header, footer, children }: { header: React.ReactNode; footer: React.ReactNode; children: React.ReactNode }) {
  if (BARE.has(usePathname())) return <main className="flex-1">{children}</main>;
  return (
    <>
      {header}
      <main className="mx-auto w-full max-w-6xl flex-1 px-4">{children}</main>
      {footer}
    </>
  );
}
