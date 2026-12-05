import { routeForIncomingLink } from '@/features/checkout/app-return';

/**
 * Every link that opens the app passes through here first (expo-router). Only the hosted
 * checkout's return link is changed: it becomes the booking screen, or nothing at all when the
 * checkout screen is already waiting for it. Every other link, App Links included, is untouched.
 * See src/features/checkout/app-return.ts.
 */
export function redirectSystemPath({ path, initial }: { path: string; initial: boolean }) {
  return routeForIncomingLink(path, initial);
}
