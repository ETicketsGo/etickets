/**
 * The optional email choices a guest buyer sees at checkout, and the exact words shown.
 *
 * ── WHY THE WORDS LIVE HERE AND NOT IN THE MESSAGE FILES ───────────────────────────
 * A consent record has to say what the person agreed to. The storefront renders these strings,
 * and the API stores the same string (looked up by version and locale) on the consent row. One
 * copy means the record cannot drift from the screen. A change of wording is a NEW version:
 * never edit a published version, because rows already point at it.
 *
 * ── THE RULES THE SCREEN FOLLOWS ───────────────────────────────────────────────────
 * Every box starts unticked. Neither is needed to buy. Neither is part of accepting the terms.
 * Tickets, receipts, refunds and event changes are sent whatever is chosen here.
 */
export const GUEST_CHOICES_VERSION = 'guest-checkout/v1';

/** What each box is for. `organizerUpdates` is that event's organizer only. */
export type GuestChoice = 'feedbackRequests' | 'organizerUpdates';

export interface GuestChoiceWording {
  feedbackRequests: string;
  /** `{organizer}` is replaced with the organizer's name. */
  organizerUpdates: string;
}

export const GUEST_CHOICE_WORDING: Record<string, Record<string, GuestChoiceWording>> = {
  'guest-checkout/v1': {
    en: {
      feedbackRequests: 'Email me once after the event to ask how it was.',
      organizerUpdates: 'Email me about new events from {organizer}.',
    },
    'fr-CA': {
      feedbackRequests: "Envoyez-moi un courriel après l'événement pour me demander mon avis.",
      organizerUpdates: 'Envoyez-moi des courriels sur les nouveaux événements de {organizer}.',
    },
  },
};

/**
 * The exact sentence shown for one box, or null for an unknown version. An unknown locale falls
 * back to English, which is what the storefront shows in that case too.
 */
export function guestChoiceText(
  version: string,
  locale: string,
  choice: GuestChoice,
  organizer: string,
): string | null {
  const byLocale = GUEST_CHOICE_WORDING[version];
  if (!byLocale) return null;
  const words = byLocale[locale] ?? byLocale.en;
  if (!words) return null;
  return words[choice].replace('{organizer}', organizer.trim() || 'the organizer');
}
