import { routeForIncomingLink } from '@/features/checkout/app-return';

/**
 * Every link that opens the app passes through here first (expo-router). Only the hosted
 * checkout's return link is changed: the router opens nothing for it, because the app's
 * deep-link handler (src/hooks/use-deep-links.ts) owns it. Every other link, App Links
 * included, is untouched. See src/features/checkout/app-return.ts.
 */
export function redirectSystemPath({ path }: { path: string; initial: boolean }) {
  return routeForIncomingLink(path);
}
