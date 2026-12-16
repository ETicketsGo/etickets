import { RESIDENCE_COUNTRIES } from '@eticketsgo/shared-types';
import { apiClient } from '@/services/api-client';

/**
 * Editing your own profile, as the website's Profile page does
 * (apps/customer-web/app/[locale]/account/profile/page.tsx): the same endpoints and the same
 * rules, so a change made in the app and one made on the site are indistinguishable.
 */

/** What GET /users/me answers (the fields the profile shows). */
export interface MyProfile {
  id: string;
  email: string | null;
  fullName: string;
  phone?: string | null;
  phoneVerified?: boolean;
  countryOfResidence?: string | null;
  memberSince?: string | null;
  roles?: string[];
}

export const fetchMyProfile = () => apiClient.get<MyProfile>('/auth/me').then((r) => r.data);

/** The web's rule for the name box: Save is off until there are two characters. */
export function isValidFullName(name: string): boolean {
  return name.trim().length >= 2;
}

export const saveFullName = (fullName: string) =>
  apiClient.patch<MyProfile>('/users/me', { fullName: fullName.trim() }).then((r) => r.data);

/** Where the person says they live; null clears it. Never inferred from anything. */
export const saveResidence = (countryOfResidence: string | null) =>
  apiClient.patch<MyProfile>('/users/me', { countryOfResidence }).then((r) => r.data);

/** Save is offered only when the choice differs from what is stored ("" means not said). */
export function residenceChanged(chosen: string, stored: string | null | undefined): boolean {
  return chosen !== (stored ?? '');
}

export const RESIDENCE_OPTIONS = RESIDENCE_COUNTRIES;

/** Adding or changing the mobile number: a code is sent, then the code attaches it. */
export const requestAttachPhoneCode = (phone: string) =>
  apiClient
    .post<{ sent: true; expiresInMinutes: number }>('/auth/phone/attach/request-code', { phone })
    .then((r) => r.data);

export const attachPhone = (phone: string, code: string) =>
  apiClient
    .post<{ phone: string }>('/auth/phone/attach/verify', { phone, code })
    .then((r) => r.data);

/**
 * The web's rule for "Send code": a number that could plausibly be dialled (six digits or more),
 * in a country a code can reach. The server is still the judge.
 */
export function canSendPhoneCode(input: {
  e164: string;
  national: string;
  smsBlocked: boolean;
  pending: boolean;
}): boolean {
  return !input.pending && !input.smsBlocked && !!input.e164 && input.national.length >= 6;
}

/** The web's rule for "Confirm": exactly six digits. */
export const isCompleteCode = (code: string): boolean => code.length === 6;

/**
 * Whether texts cannot reach the chosen country. `countries` is what GET /capabilities says
 * (absent from an older API: then we simply try).
 */
export function isSmsBlocked(countries: string[] | undefined, country: string | null): boolean {
  return (
    countries !== undefined &&
    (countries.length === 0 || (!!country && !countries.includes(country)))
  );
}

/** Add an email to a phone-only account: send a code to it, then confirm the code. */
export const requestEmailCode = (email: string) =>
  apiClient
    .post<{ sent: true; expiresInMinutes: number }>('/auth/email/request-code', { email })
    .then((r) => r.data);

export const verifyEmailCode = (email: string, code: string) =>
  apiClient.post<{ email: string }>('/auth/email/verify', { email, code }).then((r) => r.data);

/** Query keys to refresh after any profile change. A new number changes who the SMS switch is for. */
export const PROFILE_REFRESH_KEYS = [
  ['me'],
  ['notification-preferences'],
  ['marketing-consent'],
] as const;

/**
 * Confirm the emailed code. Once the server has accepted it the address IS saved, so "done" is
 * reported first; renewing the session (the token still names the old account) and refreshing
 * the user are best effort, as on the website, and never turn a saved email into an error.
 */
export async function confirmEmailCode(
  email: string,
  code: string,
  deps: {
    verify?: typeof verifyEmailCode;
    onDone: (savedEmail: string) => void;
    afterSaved: () => Promise<unknown>;
  },
): Promise<void> {
  const { email: saved } = await (deps.verify ?? verifyEmailCode)(email, code);
  deps.onDone(saved);
  try {
    await deps.afterSaved();
  } catch {
    /* the address is saved; the next renewal picks it up */
  }
}
