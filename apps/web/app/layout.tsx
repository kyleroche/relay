import type { Metadata, Viewport } from "next";
import { GeistMono } from "geist/font/mono";
import { GeistSans } from "geist/font/sans";
import { ThemeProvider } from "next-themes";
import { Chrome } from "@/components/shell/chrome";
import { SiteFooter } from "@/components/shell/site-footer";
import { SiteHeader } from "@/components/shell/site-header";
import { TimezoneSync } from "@/components/shell/tz-sync";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SITE_URL } from "@/lib/data";
import { viewerTimeZone } from "@/lib/tz-server";
import "./globals.css";

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: { default: "relay — your coding-agent subscriptions as one system", template: "%s · relay" },
  description:
    "relay is an open-source harness that turns Claude Code, Codex and Grok subscriptions into one system: a Vercel Board as the task bus, workers on your own machines, shared memory, and a feed of everything agents did and what it cost.",
  applicationName: "relay",
  keywords: ["coding agents", "Claude Code", "Codex", "Grok", "Vercel Board", "task board", "agent harness", "open source"],
  openGraph: {
    type: "website",
    siteName: "relay",
    title: "relay — your coding-agent subscriptions as one system",
    description: "A Vercel Board as the task bus, workers on your own machines, shared memory, and a feed of everything agents did and what it cost.",
    url: SITE_URL,
  },
  twitter: { card: "summary_large_image" },
  alternates: { canonical: SITE_URL },
  other: { "is-agentic-site-type": "app" },
  robots: { index: true, follow: true },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#fbfbfa" },
    { media: "(prefers-color-scheme: dark)", color: "#171718" },
  ],
};

// Sign-in: proxy.ts gates the protected routes before this renders; SiteHeader reads the
// session (lib/session.ts) for the viewer menu and the plan meters.

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const tz = await viewerTimeZone();
  return (
    <html lang="en" suppressHydrationWarning className={`${GeistSans.variable} ${GeistMono.variable}`}>
      <head>
        <link rel="ai-catalog" href="/.well-known/ai-catalog.json" />
        {/* Pages with a Markdown mirror add their own <link rel="alternate" type="text/markdown"> through metadata.alternates.types. */}
      </head>
      <body className="min-h-dvh flex flex-col">
        <ThemeProvider attribute="class" defaultTheme="system" enableSystem disableTransitionOnChange>
          <TooltipProvider delayDuration={200}>
            <Chrome header={<SiteHeader />} footer={<SiteFooter />}>
              {children}
            </Chrome>
          </TooltipProvider>
        </ThemeProvider>
        <TimezoneSync current={tz} />
      </body>
    </html>
  );
}
