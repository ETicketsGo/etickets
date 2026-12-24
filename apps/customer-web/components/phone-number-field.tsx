'use client';

import { useEffect, useState } from 'react';
import { useCity, visitorCountry } from '@eticketsgo/web-kit';
import { Input, Select } from '@/components/ui';
import { BrandSelectField, BrandTextField } from '@/components/account-brand';
import {
  PHONE_COUNTRIES,
  isPhoneCountry,
  phoneCountryGuess,
  readTypedNumber,
  toE164,
} from '@/lib/phone-number';

export interface PhoneNumberState {
  /** ISO code shown in the select; '' while nobody - person or guess - has placed them. */
  country: string;
  national: string;
  /** The full number, or '' while either half is missing. */
  e164: string;
  setCountry: (code: string) => void;
  /** Feed the number box's raw value here: a pasted +44... sets the country as well. */
  type: (typed: string) => void;
  /** Start again from a stored number (or from nothing, back on the guess). */
  reset: (e164?: string | null) => void;
}

/**
 * A phone number as country + national digits, opening on the country the visitor is in.
 *
 * ── WHERE THE COUNTRY COMES FROM ───────────────────────────────────────────────────
 * The same answer the header's city picker already fetched (`useCity().locatedCountry`: the
 * network edge's country, else the device region), then the browser's own zone and language
 * while that request is in flight or if it fails. No second request, and never a hard-coded
 * +91 or +1.
 *
 * The guess is only a starting point. The moment the person picks a country, or pastes a
 * number that names one, their answer wins and a late-arriving guess cannot move it.
 *
 * The browser half is read after hydration, never during render: the zone does not exist on
 * the server, and a first render that disagrees with the server's is a hydration error.
 */
export function usePhoneNumber(options: { countries?: readonly string[] } = {}): PhoneNumberState {
  const allowed = options.countries;
  const rawGuess = usePhoneCountryGuess();
  // With a short list (guest checkout: India and the US), the visitor's country when it is on
  // the list, otherwise the first one; the select never shows a country it does not offer.
  const guess = allowed
    ? rawGuess && allowed.includes(rawGuess)
      ? rawGuess
      : allowed[0]
    : rawGuess;
  const [chosen, setChosen] = useState<string | null>(null);
  const [national, setNational] = useState('');

  const country = chosen ?? guess ?? '';
  return {
    country,
    national,
    // Empty while the box holds a foreign "+..." number (see `type`): nothing valid to send.
    e164: national.startsWith('+') ? '' : toE164(country, national),
    setCountry: (code) => setChosen(code),
    type: (typed) => {
      const read = readTypedNumber(typed, country);
      if (read.country && allowed && !allowed.includes(read.country)) {
        // A pasted number from a country this list does not offer (+44 ...): keep exactly what
        // was typed, so it is refused as invalid, never re-read as a number in the chosen one.
        setNational(typed.trim());
        return;
      }
      if (read.country) setChosen(read.country);
      setNational(read.national);
    },
    reset: (e164) => {
      const read = e164 ? readTypedNumber(e164) : { national: '' };
      setChosen(read.country && isPhoneCountry(read.country) ? read.country : null);
      setNational(read.national);
    },
  };
}

/** Where the visitor is, as a dialable country, or null - see `usePhoneNumber`. */
export function usePhoneCountryGuess(): string | null {
  const { locatedCountry } = useCity();
  const [browser, setBrowser] = useState<string | null>(null);
  useEffect(() => setBrowser(visitorCountry()), []);
  return phoneCountryGuess(locatedCountry, browser);
}

/**
 * Country + number, side by side where there is room.
 *
 * One column on a phone, two from `sm`. The column widths are explicit: an implicit grid track
 * sizes to its widest child, which a country name is.
 */
export function PhoneNumberField({
  phone,
  ids,
  label,
  countryLabel,
  countryPlaceholder,
  required,
  autoFocus,
  error,
  hint,
  onEdit,
  countryOnly = false,
  countries,
  brand = false,
}: {
  phone: PhoneNumberState;
  ids: { country: string; number: string };
  label: string;
  countryLabel: string;
  countryPlaceholder: string;
  required?: boolean;
  autoFocus?: boolean;
  error?: string;
  /** A line under the number box, read out with it. */
  hint?: string;
  /** Called on any change, so a form can clear an error about the number. */
  onEdit?: () => void;
  /** Only the country select, for a moment when no number can be used. */
  countryOnly?: boolean;
  /**
   * Offer only these countries (ISO codes), as a narrow code select beside the number at every
   * width, with no "choose" option: guest checkout offers India and the US.
   */
  countries?: readonly string[];
  /**
   * Draw the two fields in brand tokens, for a page inside `data-brand="customer"` (the account
   * pages). The same fields, ids, labels and behaviour; only the classes differ. Sign-in keeps
   * the kit's fields until the auth pages move.
   */
  brand?: boolean;
}) {
  const CountrySelect = brand ? BrandSelectField : Select;
  const NumberInput = brand ? BrandTextField : Input;
  return (
    <div
      className={
        countries
          ? // Code beside the number; with large text on a narrow phone the number wraps under
            // the code instead of being squeezed to nothing (WCAG 1.4.10 reflow check).
            'flex flex-wrap items-start gap-3 [&>*:first-child]:w-[7.5rem] [&>*:first-child]:shrink-0 [&>*:last-child]:min-w-[min(9rem,100%)] [&>*:last-child]:flex-1'
          : countryOnly
            ? 'grid grid-cols-1'
            : 'grid grid-cols-1 gap-3 sm:grid-cols-[11rem_minmax(0,1fr)]'
      }
    >
      <CountrySelect
        id={ids.country}
        label={countryLabel}
        value={phone.country}
        onChange={(e) => {
          phone.setCountry(e.target.value);
          onEdit?.();
        }}
        required={required}
      >
        {countries ? null : <option value="">{countryPlaceholder}</option>}
        {(countries
          ? PHONE_COUNTRIES.filter((c) => countries.includes(c.code))
          : PHONE_COUNTRIES
        ).map((c) => (
          <option key={c.code} value={c.code}>
            {countries ? `${c.code} +${c.callingCode}` : `${c.name} +${c.callingCode}`}
          </option>
        ))}
      </CountrySelect>
      {!countryOnly && (
        <NumberInput
          id={ids.number}
          label={label}
          type="tel"
          inputMode="tel"
          // The national part only: the country is the field beside it.
          autoComplete="tel-national"
          autoFocus={autoFocus}
          value={phone.national}
          onChange={(e) => {
            phone.type(e.target.value);
            onEdit?.();
          }}
          required={required}
          error={error}
          hint={hint}
        />
      )}
    </div>
  );
}
