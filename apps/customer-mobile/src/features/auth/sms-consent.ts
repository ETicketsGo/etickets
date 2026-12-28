/**
 * The transactional SMS disclosure, WORD FOR WORD from the website
 * (apps/customer-web/components/sms-consent-text.tsx).
 *
 * This is the A2P 10DLC campaign's opt-in evidence: carriers compare what a person agreed to
 * with what the campaign says they agreed to. It is shown unchanged at sign-up and on the
 * notification-settings switch, in English, because that is the text that was registered.
 * Do not reword it here without changing the website and the registration with it.
 */
export const SMS_CONSENT_STATEMENT =
  'Send me transactional text messages from ETicketsGo about my bookings, tickets, event updates, cancellations, refunds, and account or service notifications. Message frequency varies. Message and data rates may apply. Reply STOP to opt out or HELP for help. Consent is not a condition of purchase.';

/** The market whose disclosure this is. Sent with the consent so the record names the version. */
export const SMS_CONSENT_COUNTRY = 'US';

/**
 * The sign-up agreement is asked only where it applies: A2P 10DLC governs messages to US
 * numbers, so anywhere else the box would be a question about a programme that does not cover
 * the person answering it. Also not asked while texting is off (nothing can be sent).
 */
export function shouldAskSmsConsent(input: {
  signUp: boolean;
  country: string | null;
  noSms: boolean;
}): boolean {
  return input.signUp && input.country === 'US' && !input.noSms;
}

/**
 * A US number always sees the full disclosure, even while texting is off (a carrier reviewer
 * judges the campaign from this screen before it is approved). Then the box is disabled and a
 * line says sign-up by text opens later.
 */
export function shouldShowDisabledSmsConsent(input: {
  signUp: boolean;
  country: string | null;
  noSms: boolean;
}): boolean {
  return input.signUp && input.country === 'US' && input.noSms;
}

/**
 * What sign-up adds to POST /auth/phone/verify. Only an affirmative tick is sent; an unticked
 * box (or a country where it is not asked) sends nothing at all.
 */
export function smsConsentFields(asked: boolean, ticked: boolean) {
  return asked && ticked ? { smsConsent: true as const, country: SMS_CONSENT_COUNTRY } : {};
}

/**
 * The notification-settings record. On records a consent bound to the verified number; off
 * records a withdrawal. The disclosure beside the switch is the US text, so it names US.
 */
export function smsConsentRecord(granted: boolean) {
  return { channel: 'sms:transactional', granted, country: SMS_CONSENT_COUNTRY };
}

/** The switch cannot be turned on until the number is verified. */
export const canToggleSmsConsent = (phoneVerified: boolean, saving: boolean) =>
  phoneVerified && !saving;
