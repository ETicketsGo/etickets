import type { Metadata } from 'next';
import Script from 'next/script';
import './globals.css';
import { cookies } from 'next/headers';
import {
  SESSION_HINT_COOKIE,
  SIDEBAR_COLLAPSED_COOKIE,
  WebProviders,
  workspaceThemeScript,
} from '@eticketsgo/web-kit';
// Self-hosted, so `next build` never downloads fonts.
import { inter } from '@eticketsgo/web-kit/fonts/inter';
/*
  The display face: Bricolage Grotesque, for titles only. `<body data-brand="console">` below makes
  every organizer surface read `--font-display` as this face (console-bridge.css), so the console's
  old display face, Plus Jakarta Sans, is not loaded here: it was preloaded on every page and
  rendered on none. Admin still loads it until phase 1 (docs/design/RESPONSIVE-FOUNDATION.md).
*/
import { brandDisplay } from '@eticketsgo/web-kit/fonts/brand-display';

export const metadata: Metadata = {
  /*
    Every tab reads "<Page> - ETicketsGo" (owner, 2026-10-19). A segment that exports a title
    gets the template; the console's own pages are client components and are named by the shell
    from the menu (shell.tsx `useConsoleTabTitle`). The default is what shows before that runs,
    and on a page with no name of its own.
  */
  title: { default: 'ETicketsGo Organizer', template: '%s - ETicketsGo' },
  description: 'Create events, manage orders, check in attendees, and track revenue.',
  manifest: '/manifest.webmanifest',
  /*
    Drawn by scripts/brand/generate-favicons.mjs. The organizer's tile is ink (the storefront's is
    paper, the admin's marigold) so the three apps can be told apart in a row of tabs.
    The SVG is what current browsers pick; the ICO and PNGs are for the ones that ask for
    /favicon.ico or a fixed size, and the apple icon is what iOS puts on a home screen.
  */
  icons: {
    icon: [
      { url: '/favicon.ico', sizes: '16x16 32x32 48x48' },
      { url: '/icon.svg', type: 'image/svg+xml' },
      { url: '/icon-32.png', sizes: '32x32', type: 'image/png' },
      { url: '/icon-16.png', sizes: '16x16', type: 'image/png' },
    ],
    apple: '/apple-touch-icon.png',
  },
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  /*
    Whether this browser said it holds a session (the hint cookie web-kit's tokenStore writes
    beside the tokens; never a credential). With it the server draws the console frame round
    the wait, so a refresh does not paint an empty page first - see `RequireAuth`'s `frame`.
  */
  const jar = await cookies();
  const sessionHint = jar.get(SESSION_HINT_COOKIE)?.value === '1';
  // The device's collapsed sidebar, so the rail is drawn from the first paint (shell-preferences.ts).
  const sidebarCollapsed = jar.get(SIDEBAR_COLLAPSED_COOKIE)?.value === '1';
  return (
    // `data-console` gives the operator consoles their teal accent; see tokens.css. The
    // storefront never sets it, which is what keeps its blue unchanged.
    <html
      lang="en"
      className={`${inter.variable} ${brandDisplay.variable}`}
      data-console=""
      suppressHydrationWarning
    >
      {/*
        `data-brand="console"` on <body>, not only on the shell: toasts, tooltips and menus are
        portalled to the body and rendered OUTSIDE the desk, so they kept the classic navy/teal
        colours. Here every organizer surface - including sign-in, the invite page and the print
        sheets - reads the brand console tokens through console-bridge.css.
      */}
      <body data-brand="console">
        {/*
          WHY THIS IS IN <body> AND NOT IN AN EXPLICIT <head>: a <head> element in this layout
          puts a non-hoistable child (this script) in the document head, and React then has to
          walk the head during hydration. Next puts its own <meta charset> there, so about one
          load in ten (QA, Chromium 390) React met that meta first, took it for the script, and
          threw error #418 - and the client re-render that follows discards the `dark` class this
          script set, so the console fell back to light. Without a <head> here Next owns the
          head and the script is body content, which hydrates by position. It still runs before
          the first paint: the parser executes it before reading the markup below it.
        */}
        <script dangerouslySetInnerHTML={{ __html: workspaceThemeScript }} />
        {/*
          This environment's public configuration (AR-17), read when the app runs rather than
          baked in at build. `beforeInteractive` is placed by Next and runs before hydration, so
          the first render already uses it; the build-time values remain the fallback.
        */}
        <Script src="/runtime-config.js" strategy="beforeInteractive" />
        <WebProviders sessionHint={sessionHint} sidebarCollapsed={sidebarCollapsed}>
          {children}
        </WebProviders>
      </body>
    </html>
  );
}
