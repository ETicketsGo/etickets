import { providerAccountVerified } from '../payments/settlement/automatic-payout-rules';

/**
 * Who may ASK for a different payment model. Pure, so every rule is unit-tested on its own.
 *
 * Asking changes nothing: an approved request is a recorded decision, and no money code reads it
 * (see docs/finance/DIRECT-ORGANIZER-PAYMENTS.md). These checks exist so the Super Admin queue
 * only holds requests from organizers it would be sensible to try a pilot with.
 */

/** Completed events an organizer needs before asking, unless the platform setting says otherwise. */
export const DEFAULT_MIN_COMPLETED_EVENTS = 3;

export type PaymentModelKind = 'EARLIER_PAYOUTS' | 'DIRECT_COLLECTION';

export type EligibilityCode =
  'ORGANIZATION_APPROVED' | 'PROVIDER_ACCOUNT_VERIFIED' | 'NO_OPEN_DISPUTE' | 'COMPLETED_EVENTS';

export interface EligibilityCheck {
  code: EligibilityCode;
  ok: boolean;
  /** One plain sentence for the organizer, true or false. */
  label: string;
}

export interface Eligibility {
  eligible: boolean;
  /** The provider for the organization's market, or null when the market has none yet. */
  provider: 'razorpay' | 'stripe' | null;
  completedEvents: number;
  minCompletedEvents: number;
  checks: EligibilityCheck[];
}

export interface EligibilityFacts {
  organizationStatus: string;
  /** Organization.registeredCountry, as stored (ISO code or name). */
  registeredCountry: string | null;
  accounts: Array<{
    provider: string;
    providerAccountId: string | null;
    onboardingStatus: string;
    payoutsEnabled: boolean;
  }>;
  openDisputes: number;
  completedEvents: number;
  minCompletedEvents: number;
}

/**
 * The payment provider of an organization's market: Razorpay in India, Stripe in the USA. Both
 * models in the evaluation are provider features (Route, Connect), so a market with neither has
 * nothing to ask for yet.
 */
export function marketProvider(registeredCountry: string | null): 'razorpay' | 'stripe' | null {
  const c = (registeredCountry ?? '').trim().toUpperCase();
  if (c === 'IN' || c === 'IND' || c === 'INDIA') return 'razorpay';
  if (c === 'US' || c === 'USA' || c === 'UNITED STATES' || c === 'UNITED STATES OF AMERICA') {
    return 'stripe';
  }
  return null;
}

/** The platform setting, read defensively: anything but a whole number from 0 up is the default. */
export function minCompletedEventsSetting(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_MIN_COMPLETED_EVENTS;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_MIN_COMPLETED_EVENTS;
}

export function paymentModelEligibility(f: EligibilityFacts): Eligibility {
  const provider = marketProvider(f.registeredCountry);
  const account = provider ? (f.accounts.find((a) => a.provider === provider) ?? null) : null;
  const providerName = provider === 'razorpay' ? 'Razorpay' : provider === 'stripe' ? 'Stripe' : '';
  const verified = provider ? providerAccountVerified(provider, account) : false;
  const checks: EligibilityCheck[] = [
    {
      code: 'ORGANIZATION_APPROVED',
      ok: f.organizationStatus === 'APPROVED',
      label:
        f.organizationStatus === 'APPROVED'
          ? 'Your organization is approved.'
          : 'Your organization must be approved first.',
    },
    {
      code: 'PROVIDER_ACCOUNT_VERIFIED',
      ok: verified,
      label: !provider
        ? 'Not available in your country yet. It needs Razorpay (India) or Stripe (USA).'
        : verified
          ? `Your ${providerName} payout account is verified.`
          : provider === 'razorpay'
            ? 'Automatic payouts through Razorpay are not set up yet. A verified bank account alone is not enough. Use "Set up automatic payouts" on this page.'
            : `Your ${providerName} payout account must be set up and verified.`,
    },
    {
      code: 'NO_OPEN_DISPUTE',
      ok: f.openDisputes === 0,
      label:
        f.openDisputes === 0
          ? 'No open payment disputes.'
          : 'A payment dispute is still open. You can ask once it is resolved.',
    },
    {
      code: 'COMPLETED_EVENTS',
      ok: f.completedEvents >= f.minCompletedEvents,
      label:
        f.completedEvents >= f.minCompletedEvents
          ? `${f.completedEvents} completed events with ETicketsGo (${f.minCompletedEvents} needed).`
          : `${f.completedEvents} of ${f.minCompletedEvents} completed events needed with ETicketsGo.`,
    },
  ];
  return {
    eligible: checks.every((c) => c.ok),
    provider,
    completedEvents: f.completedEvents,
    minCompletedEvents: f.minCompletedEvents,
    checks,
  };
}
