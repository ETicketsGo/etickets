'use client';

import { useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import {
  GUEST_CHOICES_VERSION,
  guestChoiceText,
  parseMobileNumber,
  type PhoneParseProblem,
} from '@eticketsgo/shared-types';
import { BrandInput } from '@/components/brand-forms';
import { BRAND_LINK } from '@/components/booking-brand';
import { Link, usePathname } from '@/i18n/navigation';
import { tokenStore } from '@/lib/api';
import {
  PhoneNumberField,
  usePhoneNumber,
  type PhoneNumberState,
} from '@/components/phone-number-field';
import { useMounted } from '@/lib/use-mounted';
import type { GuestChoices } from '@/lib/guest-session';

/** Who the ticket is for, once the form is satisfied with it. */
export interface GuestBuyer {
  name: string;
  email: string;
  /**
   * The guest's mobile number, E.164, checked with the API's own rule (`parseMobileNumber`).
   * Only for a guest: a signed-in buyer is never asked, and their account phone is never sent.
   */
  phone?: string;
}

/**
 * Anything that looks like an address, and nothing that cannot be one.
 *
 * Deliberately loose. The only test that matters is whether the ticket arrives, and the server
 * plus the mail provider are the ones who can answer that -- a clever pattern here rejects
 * valid addresses (an apostrophe, a long new suffix, a plus tag) and buys nothing. What it does
 * catch is the real mistake: a name typed into the email box, or an address with no domain.
 */
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export interface GuestBuyerState {
  /** True only when the browser is in charge AND nobody is signed in. */
  asGuest: boolean;
  /**
   * Signed in, but the account has no name or no email address - a phone sign-in. The same
   * fields are asked for, because tickets and the receipt have to go to a real address.
   */
  needsContact: boolean;
  buyer: GuestBuyer;
  setBuyer: Dispatch<SetStateAction<GuestBuyer>>;
  errors: { name?: string; email?: string; phone?: string };
  /** The guest's mobile number as country + national digits (see `usePhoneNumber`). */
  phone: PhoneNumberState;
  /** Clear the number's error as the guest edits it. */
  clearPhoneError: () => void;
  /**
   * The buyer, trimmed, or null -- in which case the form now says what is wrong and the
   * first bad field has focus. Call it before starting a booking and stop on null.
   */
  validate: () => GuestBuyer | null;
  /** The two optional email boxes. Both start unticked; neither is needed to buy. */
  boxes: { feedbackRequests: boolean; organizerUpdates: boolean };
  setBoxes: Dispatch<SetStateAction<{ feedbackRequests: boolean; organizerUpdates: boolean }>>;
  /**
   * What to keep for the confirmation page to send: the ticked boxes with the version and
   * language of the words shown, or null when nothing is ticked (or this is not a guest).
   */
  choices: () => GuestChoices | null;
}

/** The two field ids, so the hook can put focus where the mistake is. */
const NAME_ID = 'guest-name';
const EMAIL_ID = 'guest-email';
const PHONE_ID = 'guest-phone';
const PHONE_COUNTRY_ID = 'guest-phone-country';
/** Guest checkout takes Indian and US mobile numbers: the two markets we sell in. */
export const GUEST_PHONE_COUNTRIES = ['IN', 'US'] as const;

/** Which message key says what is wrong with the number. */
const PHONE_PROBLEM_KEY: Record<PhoneParseProblem, string> = {
  empty: 'phoneRequired',
  'no-country-code': 'phoneNoCountry',
  letters: 'phoneLetters',
  invalid: 'phoneInvalid',
};

/*
  Focus the field that is wrong.

  By id rather than by ref: the brand `BrandInput`, like the kit `Input` before it, is a plain
  function component and does not forward one, and a page-level focus helper is not a reason to change a component every app
  uses. Focusing also scrolls the field into view, which is what makes the mobile pay bar
  usable -- the button is at the bottom of the screen and the form is above the fold.
*/
function focusField(id: string): void {
  const el = typeof document === 'undefined' ? null : document.getElementById(id);
  if (el instanceof HTMLInputElement) el.focus();
}

/**
 * The state behind "buy without an account".
 *
 * ── WHY `useMounted` AND NOT JUST THE TOKEN ────────────────────────────────────────
 * `tokenStore` reads localStorage, which does not exist while the server renders. A component
 * that branched on the token alone would render the signed-in markup on the server and the
 * guest markup on the client's first pass, and React replaces the whole tree when those two
 * disagree. So the first client render matches the server -- neither form -- and the choice
 * appears a tick later.
 */
export function useGuestBuyer(
  account?: { fullName?: string | null; email?: string | null } | null,
): GuestBuyerState {
  const mounted = useMounted();
  const [buyer, setBuyer] = useState<GuestBuyer>({ name: '', email: '' });
  /*
    What the account already has is filled in, so a phone-only account with a name is asked
    only for the email. Never overwrites what was typed.
  */
  const accountName = account?.fullName?.trim() ?? '';
  const accountEmail = account?.email ?? '';
  useEffect(() => {
    if (!accountName && !accountEmail) return;
    setBuyer((p) => ({ name: p.name || accountName, email: p.email || accountEmail }));
  }, [accountName, accountEmail]);
  const [errors, setErrors] = useState<{ name?: string; email?: string; phone?: string }>({});
  // Opens on the visitor's country, like phone sign-in; the guest can change it.
  const phone = usePhoneNumber({ countries: GUEST_PHONE_COUNTRIES });
  // Never preselected (owner decision 2026-12-14): both boxes start, and stay, unticked until
  // the buyer ticks them.
  const [boxes, setBoxes] = useState({ feedbackRequests: false, organizerUpdates: false });
  const locale = useLocale();
  const g = useTranslations('storefront.guest');

  const asGuest = mounted && !tokenStore.access;

  const validate = (): GuestBuyer | null => {
    const name = buyer.name.trim();
    const email = buyer.email.trim();
    const next: { name?: string; email?: string; phone?: string } = {};
    // Two characters, not one: a single letter is never a name, and the ticket carries this.
    if (name.length < 2) next.name = g('nameRequired');
    if (!email) next.email = g('emailRequired');
    else if (!EMAIL.test(email)) next.email = g('emailInvalid');
    /*
      A guest's mobile number, by the same rule the API applies, so the form never lets through
      a number the server would refuse. A number typed with no country chosen is the
      no-country-code case, not "empty".
    */
    let phoneE164: string | undefined;
    if (asGuest) {
      const typed = phone.national.trim();
      const parsed = !typed
        ? ({ ok: false, problem: 'empty' } as const)
        : !phone.country
          ? ({ ok: false, problem: 'no-country-code' } as const)
          : !phone.e164
            ? ({ ok: false, problem: 'invalid' } as const) // e.g. a pasted +44 number
            : parseMobileNumber(phone.e164);
      if (parsed.ok) phoneE164 = parsed.e164;
      else next.phone = g(PHONE_PROBLEM_KEY[parsed.problem]);
    }
    setErrors(next);
    if (next.name) {
      focusField(NAME_ID);
      return null;
    }
    if (next.email) {
      focusField(EMAIL_ID);
      return null;
    }
    if (next.phone) {
      focusField(PHONE_ID);
      return null;
    }
    return phoneE164 ? { name, email, phone: phoneE164 } : { name, email };
  };

  return {
    asGuest,
    needsContact:
      mounted &&
      Boolean(tokenStore.access) &&
      Boolean(account) &&
      (!accountEmail || accountName.length < 2),
    buyer,
    setBuyer,
    errors,
    phone,
    clearPhoneError: () => setErrors((p) => (p.phone ? { ...p, phone: undefined } : p)),
    validate,
    boxes,
    setBoxes,
    choices: () =>
      asGuest && (boxes.feedbackRequests || boxes.organizerUpdates)
        ? { ...boxes, wordingVersion: GUEST_CHOICES_VERSION, locale }
        : null,
  };
}

/**
 * The choice a signed-out buyer gets instead of a redirect.
 *
 * ── WHAT THIS REPLACES ─────────────────────────────────────────────────────────────
 * Pressing "Continue to payment" without an account pushed the browser to /login. No
 * sentence said why, nothing said an account was needed, and the chosen tickets were left
 * behind on the page the buyer had just been taken off. People do not make an account at
 * that moment; they leave.
 *
 * Guest first, sign-in second, because that is the order of what the buyer wants. Signing in
 * comes back to this page with `next`, and both screens that use this keep the selection in
 * the browser, so the tickets are still chosen on return.
 *
 * On the brand layer, inside the event and seat pages' panels: a sunken inset rather than a
 * grey box, the brand fields (same ids, labels, hints and errors), and an ink link to sign in.
 */
export function GuestBuyerFields({
  state,
  variant = 'guest',
  organizerName,
}: {
  state: GuestBuyerState;
  /** `account`: signed in already, so no sign-in invitation - just the missing details. */
  variant?: 'guest' | 'account';
  /**
   * Who sells the event, named on the "new events" box. Without it that box is not offered:
   * a consent has to name who will write.
   */
  organizerName?: string | null;
}) {
  const g = useTranslations('storefront.guest');
  const locale = useLocale();
  const pathname = usePathname();
  const forAccount = variant === 'account';
  const organizer = organizerName?.trim() ?? '';
  const feedbackText = guestChoiceText(GUEST_CHOICES_VERSION, locale, 'feedbackRequests', '');
  const organizerText = organizer
    ? guestChoiceText(GUEST_CHOICES_VERSION, locale, 'organizerUpdates', organizer)
    : null;

  return (
    <div className="mt-4 space-y-3 rounded-brand-control bg-brand-sunken p-4">
      <div>
        <h3 className="text-brand-body font-semibold text-brand-ink">
          {g(forAccount ? 'accountTitle' : 'title')}
        </h3>
        <p className="mt-1 text-brand-meta text-brand-ink-2">
          {g(forAccount ? 'accountLead' : 'lead')}
        </p>
      </div>
      <BrandInput
        id={NAME_ID}
        label={g('nameLabel')}
        autoComplete="name"
        value={state.buyer.name}
        error={state.errors.name}
        onChange={(e) => state.setBuyer((p) => ({ ...p, name: e.target.value }))}
      />
      <BrandInput
        id={EMAIL_ID}
        label={g('emailLabel')}
        type="email"
        inputMode="email"
        autoComplete="email"
        value={state.buyer.email}
        error={state.errors.email}
        hint={g('emailHint')}
        onChange={(e) => state.setBuyer((p) => ({ ...p, email: e.target.value }))}
      />
      {/*
        A guest's mobile number, required (organizer feedback) and never verified by a code:
        the organizer may need to reach the buyer about this booking. Country first, opening on
        where the visitor is, the same pattern as phone sign-in. Not asked of a signed-in buyer.
      */}
      {forAccount ? null : (
        <PhoneNumberField
          brand
          countries={GUEST_PHONE_COUNTRIES}
          phone={state.phone}
          ids={{ country: PHONE_COUNTRY_ID, number: PHONE_ID }}
          label={g('phoneLabel')}
          countryLabel={g('phoneCountryLabel')}
          countryPlaceholder={g('phoneCountryPlaceholder')}
          error={state.errors.phone}
          hint={g('phoneHint')}
          onEdit={state.clearPhoneError}
          required
        />
      )}
      {/*
        Two sentences, on two lines. Run together they read as one -- "Already have an account?
        Sign in We keep your selection on this page." -- because the link ends a sentence and
        the reassurance starts another, with only a space between them.
      */}
      {forAccount ? null : (
        <>
          <p className="text-brand-meta text-brand-ink-2">
            {g('haveAccount')}{' '}
            <Link href={`/login?next=${encodeURIComponent(pathname)}`} className={BRAND_LINK}>
              {g('signInInstead')}
            </Link>
          </p>
          <p className="text-brand-meta text-brand-ink-2">{g('selectionKept')}</p>
          {/*
            Optional email, apart from the terms and from the ticket email. Unticked to start,
            never needed to buy. The words come from shared-types so the consent record stores
            exactly what is shown here.
          */}
          <fieldset className="space-y-2 border-t border-brand-line pt-3">
            <legend className="text-brand-meta font-medium text-brand-ink">
              {g('choicesTitle')}
            </legend>
            {feedbackText && (
              <label className="flex items-start gap-2.5 text-brand-meta text-brand-ink">
                <input
                  type="checkbox"
                  className="mt-0.5 h-4 w-4 shrink-0"
                  data-testid="guest-choice-feedback"
                  checked={state.boxes.feedbackRequests}
                  onChange={(e) =>
                    state.setBoxes((p) => ({ ...p, feedbackRequests: e.target.checked }))
                  }
                />
                <span>{feedbackText}</span>
              </label>
            )}
            {organizerText && (
              <label className="flex items-start gap-2.5 text-brand-meta text-brand-ink">
                <input
                  type="checkbox"
                  className="mt-0.5 h-4 w-4 shrink-0"
                  data-testid="guest-choice-organizer"
                  checked={state.boxes.organizerUpdates}
                  onChange={(e) =>
                    state.setBoxes((p) => ({ ...p, organizerUpdates: e.target.checked }))
                  }
                />
                <span>{organizerText}</span>
              </label>
            )}
            <p className="text-brand-meta text-brand-ink-2">{g('choicesNote')}</p>
          </fieldset>
        </>
      )}
    </div>
  );
}
