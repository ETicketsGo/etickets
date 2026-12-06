/**
 * Every link that opens the app passes through here first (expo-router).
 *
 * The router opens NOTHING for an incoming link: the app's deep-link handler
 * (src/hooks/use-deep-links.ts) is the only thing that does. It checks the scheme and host,
 * validates every id and slug, holds a link that needs an account until sign-in, and leaves a
 * checkout return alone while checkout is waiting for it.
 *
 * Both used to act on the same link. The router matched the path and opened the page, and the
 * handler opened it again, so an event or film link stacked its page twice (Back needed two
 * presses), and a plural link (`/events/<slug>`) put a not-found screen under the right page.
 *
 * On a cold start null means the app starts on its first screen, with the link's page opened
 * on top of it, so Back goes to Home.
 */
export function redirectSystemPath(_: { path: string; initial: boolean }): null {
  return null;
}
