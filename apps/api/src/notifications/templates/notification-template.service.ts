import { Injectable } from '@nestjs/common';
import {
  NotificationType,
  isPaymentFailureReason,
  money as formatMoney,
  zoneAbbrev,
} from '@eticketsgo/shared-types';
import { DEFAULT_LOCALE, isLocale, t, type Locale } from '@eticketsgo/i18n';
import { sharePermission } from './share-permission';
import { announcementText } from '../channels/transports/push-content';
import { supportRequestText } from './support-request';

/** The rendered pieces of a notification message. */
export interface RenderedTemplate {
  subject: string;
  body: string;
}

/**
 * Transactional email and in-app notifications, in the reader's language.
 *
 * ── WHY THE COPY MOVED OUT OF THIS FILE ────────────────────────────────────────────
 * It used to be a table of English string literals with `TEMPLATES: Record<string, …>` and a
 * comment reading "add locales here as they land". Adding French that way would have meant a
 * second table of literals maintained beside the first, diverging the first time somebody
 * fixed a wording in one — and the same problem again for receipts, which the Charter of the
 * French Language covers alongside email.
 *
 * The copy now lives in `@eticketsgo/i18n`, which the storefront also reads. One catalogue,
 * one place a wording is fixed, and a test that fails the build when a locale is missing a
 * key rather than letting it silently fall back to English in somebody's inbox.
 *
 * What stays here is the part that is logic rather than words: which payload fields a given
 * notification needs, how money and dates are formatted for a locale, and how to compose a
 * sentence out of pieces that may be absent.
 */
type Payload = Record<string, unknown>;

/**
 * Which regional conventions to format numbers and dates with.
 *
 * ── WHY THIS IS NOT JUST THE LOCALE ────────────────────────────────────────────────
 * `en` on its own resolves to US conventions in `Intl`, so switching the formatter from the
 * hardcoded `en-IN` to the message locale would quietly have turned "25 Aug 2026" into
 * "Aug 25, 2026" for every customer in the platform's actual market. Adding French must not
 * change what an English-reading customer in Chennai sees, so the mapping is written down
 * instead of falling out of a default nobody chose.
 *
 * `fr-CA` needs no mapping: Canadian French conventions are exactly what a Quebec reader
 * expects, down to `123,45 $` with the sign trailing.
 */
const FORMAT_LOCALE: Record<Locale, string> = {
  en: 'en-IN',
  'fr-CA': 'fr-CA',
};

/** Reads a payload field as a printable string, with a fallback. */
/** The kind of review an EVENT_SUBMITTED payload asks for; NEW when it does not say. */
export function reviewKindOf(p: Payload): 'NEW' | 'CHANGES' | 'RESUME' | 'RESUME_WITH_CHANGES' {
  const k = p.reviewKind;
  return k === 'CHANGES' || k === 'RESUME' || k === 'RESUME_WITH_CHANGES' ? k : 'NEW';
}

/**
 * A payload value as text, or the fallback when it is missing. Blank counts as missing:
 * producers send `actor?.email ?? ''` when an account is gone, and an empty name left
 * sentences like " submitted a change ... :  cannot." in real emails.
 */
function str(p: Payload, key: string, fallback = ''): string {
  const v = p[key];
  return v === undefined || v === null || String(v).trim() === '' ? fallback : String(v);
}

/**
 * A booking as a human refers to it.
 *
 * Prefers the public reference (`ETG-IND-2026-000123`) — the string printed on the receipt
 * and the one somebody can read down a phone to support. Falls back to the database id only
 * when no reference exists, which is a booking that was never confirmed.
 *
 * A booking has no reference until it is PAID, so a notification about an unpaid one must not
 * come through here — that is how "booking cmtwoqn9g000aediehsf66ngg" reached a customer whose
 * payment had failed. PAYMENT_FAILED names the event, time and amount instead.
 */
/**
 * A reason somebody typed, ready to sit inside a sentence that ends it with its own full stop.
 * "The poster is not licensed." printed as "Reason: The poster is not licensed.." before.
 */
export function cleanReason(raw: string): string {
  return raw.trim().replace(/[.!?\s]+$/, '');
}

/** A sentence that is certain to end in a full stop, for text a person wrote and a template continues. */
export function endSentence(raw: string): string {
  const text = raw.trim();
  return text === '' || /[.!?]$/.test(text) ? text : `${text}.`;
}

/** A currency in words: "Indian rupee", or the bare code for one the catalogue has no name for. */
export function currencyName(locale: Locale, code: string): string {
  const upper = code.trim().toUpperCase();
  return ['INR', 'USD', 'CAD'].includes(upper) ? t(locale, `emails.currency.${upper}`) : upper;
}

/** "Indian rupee (INR)": the name for people and the code for anybody reconciling. */
export function currencyLabel(locale: Locale, code: string): string {
  const upper = code.trim().toUpperCase();
  if (!upper) return '';
  const name = currencyName(locale, upper);
  return name === upper ? upper : `${name} (${upper})`;
}

function bookingName(locale: Locale, p: Payload): string {
  const reference = str(p, 'reference').trim();
  return reference || str(p, 'bookingId', t(locale, 'emails.fragments.yourBooking'));
}

/**
 * "2:35 am (IST)" — a clock time at the venue, named. Empty when the payload has none.
 * The same venue-clock rule as {@link whenClause}; see there for why it is not the reader's.
 */
function clockClause(locale: Locale, iso: string, timeZoneRaw: string): string {
  const at = new Date(iso);
  if (!iso || Number.isNaN(at.getTime())) return '';
  const timeZone = timeZoneRaw.trim() || 'UTC';
  const opts: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit', timeZone };
  try {
    const time = at.toLocaleTimeString(FORMAT_LOCALE[locale], opts);
    // English: the platform's one zone name (MST, IST), as the storefront and console print it.
    const zone =
      locale === 'en'
        ? zoneAbbrev(at, timeZone)
        : (new Intl.DateTimeFormat(FORMAT_LOCALE[locale], { timeZone, timeZoneName: 'short' })
            .formatToParts(at)
            .find((part) => part.type === 'timeZoneName')?.value ?? timeZone);
    return `${time} (${zone})`;
  } catch {
    return `${at.toLocaleTimeString(FORMAT_LOCALE[locale], { ...opts, timeZone: 'UTC' })} (UTC)`;
  }
}

/**
 * Money, as money, in the reader's conventions.
 *
 * The refund notice used to read "A refund of 31600 (minor units)". Minor units are how the
 * platform stores money so it never rounds; they are not how anyone reads it. `Intl` also
 * knows which currencies have no decimal place, which a hand-rolled divide-by-100 does not —
 * and it knows that Canadian French writes `123,45 $` with the symbol trailing, which is the
 * kind of detail that makes a receipt look translated rather than written.
 */
export function moneyValue(
  locale: Locale,
  p: Payload,
  key: string,
  currencyKey = 'currency',
): string {
  const minor = Number(str(p, key, '0')) || 0;
  const currency = str(p, currencyKey, 'INR') || 'INR';
  /*
    Delegated rather than formatted here. This was one of five independent implementations
    and they disagreed: the same ₹355.22 printed as ₹355 on the storefront, ₹355.22 on the
    receipt, and grouped differently again between the receipt and these emails. One
    formatter is the only arrangement in which they cannot drift apart.

    `undefined` for English lets the shared formatter pick the locale the CURRENCY calls for,
    which is en-IN for rupees — the Indian grouping these templates already used.
  */
  return formatMoney(
    minor,
    currency,
    locale === DEFAULT_LOCALE ? undefined : FORMAT_LOCALE[locale],
  );
}

/**
 * " on 25 Aug 2026, 9:28 pm (IST)" — empty when the payload carries no start time.
 *
 * ── WHICH CLOCK ────────────────────────────────────────────────────────────────────
 * Reported from QA: the ticket said 9:28 pm and the notification said 8:58 am the next
 * day. Both were rendering the same instant — the pages render in the READER'S browser
 * zone, and this template had `Asia/Kolkata` hardcoded. Eleven and a half hours apart, and
 * neither number was wrong on its own terms.
 *
 * A showtime is not a fact about the reader. "The film starts at 9:28 pm" means 9:28 pm at
 * the venue, whoever is reading and wherever they are. So the venue's own timezone is what
 * gets quoted, and it is NAMED — an unlabelled time is exactly the ambiguity that produced
 * this report.
 *
 * The LANGUAGE of the rendering follows the reader even though the CLOCK does not: a French
 * reader wants "25 août" for a show in Mumbai. Those are different questions and conflating
 * them is what caused the original bug.
 *
 * With no timezone on the payload it falls back to UTC and says so, rather than silently
 * picking the server's zone, which would make the output depend on where it happens to run.
 */
function whenClause(locale: Locale, p: Payload): string {
  const when = whenValue(locale, p);
  return when ? t(locale, 'emails.fragments.when', { when }) : '';
}

/**
 * The same instant as a bare value - "25 Aug 2026, 9:28 pm (IST)" - with no sentence around
 * it, for the HTML mail, which shows it as a row rather than inside a clause. One function
 * produces both, so the row and the sentence can never disagree about the time or the zone.
 */
export function whenValue(locale: Locale, p: Payload): string {
  const raw = str(p, 'startsAt').trim();
  if (!raw) return '';
  const at = new Date(raw);
  if (Number.isNaN(at.getTime())) return '';
  const timeZone = str(p, 'timeZone').trim() || 'UTC';
  const opts: Intl.DateTimeFormatOptions = {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone,
  };
  let when: string;
  let zone: string;
  try {
    when = at.toLocaleString(FORMAT_LOCALE[locale], opts);
    zone =
      locale === 'en'
        ? zoneAbbrev(at, timeZone)
        : (new Intl.DateTimeFormat(FORMAT_LOCALE[locale], { timeZone, timeZoneName: 'short' })
            .formatToParts(at)
            .find((part) => part.type === 'timeZoneName')?.value ?? timeZone);
  } catch {
    // An unresolvable zone must not cost the customer their confirmation.
    when = at.toLocaleString(FORMAT_LOCALE[locale], { ...opts, timeZone: 'UTC' });
    zone = 'UTC';
  }
  return `${when} (${zone})`;
}

/** A calendar date with no time: "20 Dec 2026". For a deadline that is a day, not a moment. */
export function dateValue(locale: Locale, raw: string): string {
  const value = raw.trim();
  const at = new Date(value);
  if (!value || Number.isNaN(at.getTime())) return value;
  return at.toLocaleDateString(FORMAT_LOCALE[locale], {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

/** One event's line of an organizer's daily sales summary, ready to print. */
export interface SalesSummaryLine {
  eventTitle: string;
  /** "3 tickets sold, sales $120.00, refunds $20.00" in the reader's language and currency. */
  detail: string;
}

/**
 * The per-event lines of ORGANIZER_DAILY_SALES_SUMMARY. The payload carries minor units and a
 * currency per line (an organization can sell in more than one), formatted here with the one
 * shared money formatter. Anything malformed is skipped rather than printed.
 */
export function salesSummaryLines(locale: Locale, p: Payload): SalesSummaryLine[] {
  const raw = Array.isArray(p.lines) ? p.lines : [];
  const out: SalesSummaryLine[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const l = entry as Payload;
    const tickets = Number(l.tickets) || 0;
    const refunds = Number(l.refundsMinor) || 0;
    const values = {
      tickets:
        tickets === 1
          ? t(locale, 'emails.ORGANIZER_DAILY_SALES_SUMMARY.oneTicket')
          : t(locale, 'emails.ORGANIZER_DAILY_SALES_SUMMARY.manyTickets', { count: tickets }),
      sales: moneyValue(locale, l, 'grossMinor'),
      refunds: moneyValue(locale, l, 'refundsMinor'),
    };
    out.push({
      eventTitle: str(l, 'eventTitle', t(locale, 'emails.fragments.yourEvent')),
      detail: t(
        locale,
        refunds > 0
          ? 'emails.ORGANIZER_DAILY_SALES_SUMMARY.lineWithRefunds'
          : 'emails.ORGANIZER_DAILY_SALES_SUMMARY.line',
        values,
      ),
    });
  }
  return out;
}

/** A fragment, or nothing at all when the payload has no value for it. */
function optional(locale: Locale, key: string, values: Record<string, unknown>): string {
  const only = Object.values(values)[0];
  return only === undefined || only === null || String(only).trim() === ''
    ? ''
    : t(locale, `emails.fragments.${key}`, values);
}

/** The lifecycle actions EVENT_LIFECYCLE_CHANGED carries; ARCHIVED when a payload does not say. */
export const LIFECYCLE_ACTIONS = [
  'CANCELLED',
  'SHOW_CANCELLED',
  'RESCHEDULED',
  'ARCHIVED',
  'PAUSED',
] as const;
export type LifecycleActionWord = (typeof LIFECYCLE_ACTIONS)[number];

export function lifecycleActionOf(p: Payload): LifecycleActionWord {
  const a = p.action;
  return (LIFECYCLE_ACTIONS as readonly unknown[]).includes(a)
    ? (a as LifecycleActionWord)
    : 'ARCHIVED';
}

const EVENT_STATUS_WORDS = [
  'DRAFT',
  'UNDER_REVIEW',
  'PUBLISHED',
  'PAUSED',
  'SOLD_OUT',
  'CANCELLED',
  'COMPLETED',
  'ARCHIVED',
];
const ACTOR_ROLE_WORDS = [
  'ORGANIZER_OWNER',
  'ORGANIZER_MANAGER',
  'CHECKIN_STAFF',
  'ADMIN',
  'SUPER_ADMIN',
];

/** An event status in words ("Published"), or the code made readable for one the catalogue lacks. */
export function eventStatusWords(locale: Locale, status: string): string {
  const code = status.trim();
  if (EVENT_STATUS_WORDS.includes(code))
    return t(locale, `emails.EVENT_LIFECYCLE_CHANGED.status.${code}`);
  return code.toLowerCase().replace(/_/g, ' ');
}

/** "Asha Rao (organizer owner)": who acted, and in what role. */
export function lifecycleActor(locale: Locale, p: Payload): string {
  const name = str(p, 'actorName', t(locale, 'emails.fragments.anOrganizer'));
  const code = str(p, 'actorRole');
  const role = ACTOR_ROLE_WORDS.includes(code)
    ? t(locale, `emails.EVENT_LIFECYCLE_CHANGED.role.${code}`)
    : code.toLowerCase().replace(/_/g, ' ');
  return role ? t(locale, 'emails.EVENT_LIFECYCLE_CHANGED.actor', { name, role }) : name;
}

/**
 * The event's dates at the venue: "29 Sept 2026, 9:00 pm (IST)", or the first of them and how
 * many more. From `schedule` (the first few dates) and `sessionCount` (all of them).
 */
export function lifecycleSchedule(locale: Locale, p: Payload): string {
  const list = Array.isArray(p.schedule) ? (p.schedule as { startsAt?: unknown }[]) : [];
  const count = Number(p.sessionCount ?? list.length) || 0;
  const first = list[0]?.startsAt
    ? whenValue(locale, { startsAt: list[0].startsAt, timeZone: p.timeZone })
    : '';
  if (!first)
    return count === 0 && 'sessionCount' in p
      ? t(locale, 'emails.EVENT_LIFECYCLE_CHANGED.noDates')
      : '';
  return count > 1
    ? t(locale, 'emails.EVENT_LIFECYCLE_CHANGED.moreDates', { first, count: count - 1 })
    : first;
}

const TRANSFER_FAILURE_CODES = [
  'reversal-refused',
  'reversal-outcome-unknown',
  'reversal-evidence-mismatch',
  'provider-transfer-failed',
];

/** Why a transfer failed, in words, for the codes we know. Provider prose is never printed here. */
export function transferFailureReason(locale: Locale, p: Payload): string {
  const code = str(p, 'error').trim();
  return TRANSFER_FAILURE_CODES.includes(code)
    ? t(locale, `emails.TRANSFER_FAILED.reasons.${code}`)
    : '';
}

type Builder = (locale: Locale, p: Payload) => RenderedTemplate;

/**
 * How each notification composes itself from the catalogue.
 *
 * Every piece is omitted rather than printed empty when the payload lacks it, so an older
 * queued notification still renders as a sentence instead of one with holes in it.
 */
const BUILDERS: Partial<Record<NotificationType, Builder>> = {
  [NotificationType.BOOKING_CONFIRMED]: (l, p) => {
    const tickets = Number(str(p, 'tickets', '0')) || 0;
    const event = str(p, 'eventTitle').trim();
    const seats = str(p, 'seats').trim();
    return {
      subject: event
        ? t(l, 'emails.BOOKING_CONFIRMED.subjectWithEvent', { event })
        : t(l, 'emails.BOOKING_CONFIRMED.subject'),
      body: t(l, 'emails.BOOKING_CONFIRMED.body', {
        count: t(l, 'emails.fragments.ticketCount', { count: tickets }),
        forEvent: optional(l, 'forEvent', { event }),
        when: whenClause(l, p),
        seats: optional(l, 'seats', { seats }),
        reference: bookingName(l, p),
        /*
          The way back in for somebody who bought without an account, and the tickets page in
          their account for somebody who has one (`linkTo`). Two sentences because the two
          links differ: the guest's opens the tickets with no sign-in, the account holder's
          asks them to sign in first.

          Optional, like every other fragment here, for the reason the file's header gives: this
          row may have been queued before the field existed, and a required `{link}` would print
          literally in the one message that carries a customer's tickets. It is in the BODY, not
          the subject: a subject shows on a locked screen, and the guest link is a bearer
          credential.
        */
        link: optional(l, p.linkTo === 'ACCOUNT_TICKETS' ? 'accountTicketsLink' : 'accessLink', {
          link: str(p, 'link'),
        }),
      }),
    };
  },

  /*
    A guest asking for their booking back. The whole message is the link, so there is nothing
    optional about it — and nothing else in it either: the request came from somebody who typed
    a reference and an address, and naming the show would tell whoever reads the inbox what was
    bought before anything has verified that they are the buyer.
  */
  [NotificationType.GUEST_BOOKING_ACCESS]: (l, p) => ({
    subject: t(l, 'emails.GUEST_BOOKING_ACCESS.subject'),
    body: t(l, 'emails.GUEST_BOOKING_ACCESS.body', { link: str(p, 'link') }),
  }),

  /*
    Account security. The link is a live credential, so it appears in the BODY and nowhere
    else — not in the subject, which shows in notification previews on a locked screen.
  */
  [NotificationType.PASSWORD_RESET_REQUESTED]: (l, p) => ({
    subject: t(l, 'emails.PASSWORD_RESET_REQUESTED.subject'),
    body: t(l, 'emails.PASSWORD_RESET_REQUESTED.body', {
      link: str(p, 'link'),
      minutes: str(p, 'minutes'),
    }),
  }),

  /*
    A code proving an address. Like the reset link it is a live credential, so it is in the BODY
    only - never the subject, which a locked screen shows.
  */
  [NotificationType.EMAIL_VERIFICATION_CODE]: (l, p) => ({
    subject: t(l, 'emails.EMAIL_VERIFICATION_CODE.subject'),
    /*
      Two purposes, one code: ADDING an address to a phone-only account, or CONFIRMING the
      address an account already has (asked before a team invitation can be accepted).
    */
    body: t(
      l,
      str(p, 'purpose') === 'confirm'
        ? 'emails.EMAIL_VERIFICATION_CODE.confirmBody'
        : 'emails.EMAIL_VERIFICATION_CODE.body',
      { code: str(p, 'code'), minutes: str(p, 'minutes') },
    ),
  }),

  /*
    An invitation to join a team. The link is a credential, so it is in the BODY only - never
    the subject, which a locked screen shows. It is useless without signing in as this address,
    and the message says so, so a person who did not expect it knows nothing happens if they
    ignore it.
  */
  [NotificationType.TEAM_INVITATION]: (l, p) => ({
    subject: t(l, 'emails.TEAM_INVITATION.subject', {
      organizationName: str(p, 'organizationName'),
    }),
    body: t(l, 'emails.TEAM_INVITATION.body', {
      inviterName: str(p, 'inviterName'),
      organizationName: str(p, 'organizationName'),
      role: str(p, 'role'),
      link: str(p, 'link'),
      days: str(p, 'days'),
    }),
  }),

  [NotificationType.PASSWORD_CHANGED]: (l) => ({
    subject: t(l, 'emails.PASSWORD_CHANGED.subject'),
    body: t(l, 'emails.PASSWORD_CHANGED.body'),
  }),

  /*
    A payment that did not go through: which booking, how much, why, and what to do.

    Every piece is optional so a notification queued before these fields existed still reads
    as a sentence. The reason is one of our own codes, never the provider's prose. There is no
    booking reference in it: an unpaid booking does not have one, and the fallback was the
    database id.
  */
  [NotificationType.PAYMENT_FAILED]: (l, p) => {
    const event = str(p, 'eventTitle').trim();
    const reason = str(p, 'reason').trim();
    const hasAmount = str(p, 'amountMinor').trim() !== '';
    const heldUntil = clockClause(l, str(p, 'heldUntil'), str(p, 'timeZone'));
    return {
      subject: event
        ? t(l, 'emails.PAYMENT_FAILED.subjectWithEvent', { event })
        : t(l, 'emails.PAYMENT_FAILED.subject'),
      body: t(l, 'emails.PAYMENT_FAILED.body', {
        amount: hasAmount
          ? t(l, 'emails.fragments.amountOf', { amount: moneyValue(l, p, 'amountMinor') })
          : '',
        forEvent: optional(l, 'forEvent', { event }),
        when: whenClause(l, p),
        reason:
          isPaymentFailureReason(reason) && reason !== 'UNKNOWN'
            ? t(l, `emails.paymentFailureReason.${reason}`)
            : '',
        retry: heldUntil
          ? t(l, 'emails.fragments.heldUntil', { time: heldUntil })
          : t(l, 'emails.fragments.retryLater'),
      }),
    };
  },

  [NotificationType.EVENT_REMINDER]: (l, p) => ({
    subject: t(l, 'emails.EVENT_REMINDER.subject'),
    body: t(l, 'emails.EVENT_REMINDER.body', {
      event: str(p, 'eventName', t(l, 'emails.fragments.yourEvent')),
      startingAt: optional(l, 'startingAt', { startsAt: str(p, 'startsAt') }),
    }),
  }),

  /*
    The new time is rendered through the same `whenClause` the confirmation uses, so it lands
    in the venue's zone and the reader's language. Getting that wrong here would be worse than
    anywhere else on the platform: the entire message is a time, and a time in the wrong zone
    sends somebody to the cinema on the wrong evening.
  */
  [NotificationType.SHOW_CHANGED]: (l, p) => ({
    subject: t(l, 'emails.SHOW_CHANGED.subject'),
    body: t(l, 'emails.SHOW_CHANGED.body', {
      event: str(p, 'eventTitle', t(l, 'emails.fragments.yourEvent')),
      reference: bookingName(l, p),
      when: whenClause(l, p),
    }),
  }),

  /*
    The show being called off, which is a different message from the customer's own
    cancellation below: it has to say WHICH show and WHEN it was, because the reader did not
    initiate this and may be about to travel to it.

    Four readers. An online buyer is told a refund follows, and one does; one whose booking
    was free is told there is nothing to refund, because nothing was paid. A buyer who paid
    cash at the counter is not: no refund is sent anywhere, the cash is given back at the venue,
    so they are told that, how much, and the reference to show. And a walk-up cash sale with no
    buyer email has the organization's address on it, so that copy goes to the people who must
    repay the buyer: it says whom and how much.
  */
  [NotificationType.SHOW_CANCELLED]: (l, p) => {
    const vars = {
      event: str(p, 'eventTitle', t(l, 'emails.fragments.yourEvent')),
      reference: bookingName(l, p),
      when: whenClause(l, p),
    };
    if (p.paidInCash === true && str(p, 'cashRecipient') === 'ORGANIZER') {
      return {
        subject: t(l, 'emails.SHOW_CANCELLED.subjectOrganizerCash'),
        body: t(l, 'emails.SHOW_CANCELLED.bodyOrganizerCash', {
          ...vars,
          amount: moneyValue(l, p, 'amountMinor'),
          buyer: str(p, 'buyerName').trim() || t(l, 'emails.fragments.theBuyer'),
        }),
      };
    }
    if (p.paidInCash === true) {
      return {
        subject: t(l, 'emails.SHOW_CANCELLED.subject'),
        body: t(l, 'emails.SHOW_CANCELLED.bodyCash', {
          ...vars,
          amount: moneyValue(l, p, 'amountMinor'),
        }),
      };
    }
    // A free booking: nothing was paid, so no refund is promised.
    if (str(p, 'refundStatus') === 'NOTHING_TO_REFUND') {
      return {
        subject: t(l, 'emails.SHOW_CANCELLED.subject'),
        body: t(l, 'emails.SHOW_CANCELLED.bodyFree', vars),
      };
    }
    return {
      subject: t(l, 'emails.SHOW_CANCELLED.subject'),
      body: t(l, 'emails.SHOW_CANCELLED.body', vars),
    };
  },

  /*
    The customer's own booking ending, which is not the show being called off (that is
    SHOW_CANCELLED above, and a booking ended by it is told there and only there). Which
    booking, for what and when, so somebody with several can tell which one, and what happens
    to the money. `refundStatus` is set by the producer; a free booking has nothing to give
    back and says so, rather than leaving the reader waiting for a refund.
  */
  [NotificationType.BOOKING_CANCELLED]: (l, p) => {
    const event = str(p, 'eventTitle').trim();
    return {
      subject: t(l, 'emails.BOOKING_CANCELLED.subject'),
      body: t(l, 'emails.BOOKING_CANCELLED.body', {
        reference: bookingName(l, p),
        forEvent: optional(l, 'forEvent', { event }),
        when: whenClause(l, p),
        refund:
          str(p, 'refundStatus') === 'NOTHING_TO_REFUND'
            ? t(l, 'emails.fragments.nothingToRefund')
            : '',
      }),
    };
  },

  /*
    One notice per refund, sent when the provider accepts it. Razorpay often answers "processing"
    rather than "processed", and nothing later sends a second notice when the bank finishes, so
    the wording follows the stage the refund was really in: "sent to your bank" while it is
    processing, "complete" only when the provider said so. Telling somebody their refund is
    complete while it is still moving is the message they forward to support a week later.
  */
  [NotificationType.REFUND_COMPLETED]: (l, p) => {
    const processing = p.stage === 'processing';
    return {
      subject: t(
        l,
        processing
          ? 'emails.REFUND_COMPLETED.subjectProcessing'
          : 'emails.REFUND_COMPLETED.subject',
      ),
      body: t(
        l,
        processing ? 'emails.REFUND_COMPLETED.bodyProcessing' : 'emails.REFUND_COMPLETED.body',
        {
          amount: moneyValue(l, p, 'amountMinor'),
          reference: bookingName(l, p),
        },
      ),
    };
  },

  /*
    A refund has been ASKED for, which is not the same as paid — and this one may not have been
    asked for by the person reading it. A guest access link is forwardable, so the body says
    plainly what to do if this was not you: nothing has been decided yet, and the organizer is
    who decides. No link in it: the reader either has the emailed link already or is the person
    who should not be given one.
  */
  [NotificationType.REFUND_REQUESTED]: (l, p) => ({
    subject: t(
      l,
      p.showCancelled
        ? 'emails.REFUND_REQUESTED.subjectShowCancelled'
        : 'emails.REFUND_REQUESTED.subject',
    ),
    // A refund the cancellation opened is nobody's request, so it is not warned about as one.
    body: t(
      l,
      p.showCancelled
        ? 'emails.REFUND_REQUESTED.bodyShowCancelled'
        : 'emails.REFUND_REQUESTED.body',
      {
        amount: moneyValue(l, p, 'amountMinor'),
        reference: bookingName(l, p),
      },
    ),
  }),

  [NotificationType.TICKET_CHECKED_IN]: (l, p) => ({
    subject: t(l, 'emails.TICKET_CHECKED_IN.subject'),
    // The serial is the number printed on the ticket. Without one, no database id stands in.
    body: str(p, 'serial').trim()
      ? t(l, 'emails.TICKET_CHECKED_IN.body', { serial: str(p, 'serial').trim() })
      : t(l, 'emails.TICKET_CHECKED_IN.bodyNoSerial'),
  }),

  [NotificationType.ATTENDEE_INVITED]: (l, p) => ({
    subject: t(l, 'emails.ATTENDEE_INVITED.subject'),
    body: t(l, 'emails.ATTENDEE_INVITED.body', {
      ref: optional(l, 'ref', { ref: str(p, 'ref') }),
    }),
  }),

  [NotificationType.ATTENDEE_ACCEPTED]: (l, p) => ({
    subject: t(l, 'emails.ATTENDEE_ACCEPTED.subject'),
    body: t(l, 'emails.ATTENDEE_ACCEPTED.body', {
      attendee: str(p, 'attendee', t(l, 'emails.fragments.theAttendee')),
    }),
  }),

  [NotificationType.ATTENDEE_DECLINED]: (l) => ({
    subject: t(l, 'emails.ATTENDEE_DECLINED.subject'),
    body: t(l, 'emails.ATTENDEE_DECLINED.body'),
  }),

  [NotificationType.TICKET_TRANSFERRED]: (l) => ({
    subject: t(l, 'emails.TICKET_TRANSFERRED.subject'),
    body: t(l, 'emails.TICKET_TRANSFERRED.body'),
  }),

  [NotificationType.SHARE_CREATED]: (l, p) => ({
    subject: t(l, 'emails.SHARE_CREATED.subject'),
    body: t(l, 'emails.SHARE_CREATED.body', {
      permission: sharePermission(l, str(p, 'permission')),
      url: str(p, 'url', ''),
    }),
  }),

  [NotificationType.SHARE_VIEWED]: (l) => ({
    subject: t(l, 'emails.SHARE_VIEWED.subject'),
    body: t(l, 'emails.SHARE_VIEWED.body'),
  }),

  [NotificationType.SHARE_REVOKED]: (l) => ({
    subject: t(l, 'emails.SHARE_REVOKED.subject'),
    body: t(l, 'emails.SHARE_REVOKED.body'),
  }),

  /*
    Onboarding and approval.

    Every one of these names the thing waiting and who it is waiting on. Without a template
    the generic fallback renders the type alone — technically a notification, and useless as
    an email to a person deciding whether a business may sell tickets.
  */
  [NotificationType.ORGANIZATION_REGISTERED]: (l, p) => {
    const organization = str(p, 'organizationName', t(l, 'emails.fragments.anOrganization'));
    return {
      subject: t(l, 'emails.ORGANIZATION_REGISTERED.subject', { organization }),
      body: t(l, 'emails.ORGANIZATION_REGISTERED.body', {
        organization,
        contact: str(p, 'contactEmail', t(l, 'emails.fragments.notProvided')),
      }),
    };
  },

  [NotificationType.ORGANIZATION_APPROVED]: (l, p) => {
    const organization = str(p, 'organizationName', t(l, 'emails.fragments.yourOrganization'));
    return {
      subject: t(l, 'emails.ORGANIZATION_APPROVED.subject', { organization }),
      body: t(l, 'emails.ORGANIZATION_APPROVED.body', { organization }),
    };
  },

  [NotificationType.ORGANIZATION_CHANGES_REQUESTED]: (l, p) => {
    const organization = str(p, 'organizationName', t(l, 'emails.fragments.yourOrganization'));
    return {
      subject: t(l, 'emails.ORGANIZATION_CHANGES_REQUESTED.subject', { organization }),
      body: t(l, 'emails.ORGANIZATION_CHANGES_REQUESTED.body', {
        organization,
        // Each item with what to change: "Your address: add your flat number." A request that
        // names nothing would leave the organizer guessing, which is the chase this replaces.
        corrections: str(p, 'corrections', ''),
      }),
    };
  },

  [NotificationType.ORGANIZATION_REJECTED]: (l, p) => {
    const organization = str(p, 'organizationName', t(l, 'emails.fragments.yourOrganization'));
    return {
      subject: t(l, 'emails.ORGANIZATION_REJECTED.subject', { organization }),
      body: t(l, 'emails.ORGANIZATION_REJECTED.body', {
        organization,
        // The reason is the whole value of this message: "rejected" with no cause leaves
        // somebody unable to act, and support answering the same question every time.
        reason: optional(l, 'reason', { reason: cleanReason(str(p, 'reason')) }),
      }),
    };
  },

  /*
    Four kinds of review, each named in the subject, because a reviewer triages from the inbox:
    a new event, changes to an approved one, a paused event asking to go back on sale, and one
    changed while paused. A payload from before `reviewKind` existed reads as a new event, which
    is what every submission used to say.
  */
  [NotificationType.EVENT_SUBMITTED]: (l, p) => {
    const kind = reviewKindOf(p);
    const suffix = kind === 'NEW' ? '' : `_${kind}`;
    const count = Number(str(p, 'changeCount', '')) || 0;
    return {
      subject: t(l, `emails.EVENT_SUBMITTED.subject${suffix}`, {
        event: str(p, 'eventTitle', t(l, 'emails.fragments.anEvent')),
      }),
      body: t(l, `emails.EVENT_SUBMITTED.body${suffix}`, {
        organization: str(p, 'organizationName', t(l, 'emails.fragments.anOrganizer')),
        event: str(p, 'eventTitle', t(l, 'emails.fragments.anEvent')),
        changes: count > 0 ? t(l, 'emails.EVENT_SUBMITTED.changeCount', { count }) : '',
      }),
    };
  },

  /*
    The reason is carried rather than summarised here: the sellability check already produced
    a sentence naming the seat category or the ticket type, and re-deriving a vaguer one from
    a code would tell the organizer less than the thing that found it.
  */
  [NotificationType.EVENT_NOT_SELLABLE]: (l, p) => {
    const event = str(p, 'eventTitle', t(l, 'emails.fragments.yourEvent'));
    const reason = str(p, 'reason').trim();
    return {
      subject: t(l, 'emails.EVENT_NOT_SELLABLE.subject', { event }),
      body: t(l, 'emails.EVENT_NOT_SELLABLE.body', { event, reason: endSentence(reason) }),
    };
  },

  /*
    The platform team's copy of what an organizer did to an event they reviewed. One subject per
    action, because a reviewer triages from the inbox; the body names who did it, in what role,
    the status it left and the reason, in the venue's own time.
  */
  [NotificationType.EVENT_LIFECYCLE_CHANGED]: (l, p) => {
    const action = lifecycleActionOf(p);
    const event = str(p, 'eventTitle', t(l, 'emails.fragments.anEvent'));
    const reason = str(p, 'reason').trim();
    const at = (key: string) =>
      str(p, key) ? whenValue(l, { startsAt: p[key], timeZone: p.timeZone }) : '';
    return {
      subject: t(l, `emails.EVENT_LIFECYCLE_CHANGED.subject_${action}`, { event }),
      body: t(l, `emails.EVENT_LIFECYCLE_CHANGED.body_${action}`, {
        actor: lifecycleActor(l, p),
        organization: str(p, 'organizationName', t(l, 'emails.fragments.anOrganization')),
        event,
        from: eventStatusWords(l, str(p, 'previousStatus')),
        to: eventStatusWords(l, str(p, 'newStatus')),
        reason: reason ? t(l, 'emails.fragments.reason', { reason: cleanReason(reason) }) : '',
        when: at('startsAt'),
        was: at('previousStartsAt'),
        now: at('startsAt'),
      }),
    };
  },

  [NotificationType.EVENT_APPROVED]: (l, p) => {
    const event = str(p, 'eventTitle', t(l, 'emails.fragments.yourEvent'));
    return {
      subject: t(l, 'emails.EVENT_APPROVED.subject', { event }),
      body: t(l, 'emails.EVENT_APPROVED.body', { event }),
    };
  },

  /*
    The organization's bank account changed, was verified, or was turned down.

    Built from MASKED fields only (bank, last four digits, currency, the names of the fields that
    changed). The payload never holds a full number, so no template here can print one.
  */
  /*
    A settlement is ready, and later, paid. The buyer-paid fees are said not to be deducted
    because that is the question an organizer asks first when the figure is lower than the
    total their buyers paid.
  */
  [NotificationType.PAYOUT_READY]: (l, p) => {
    const values = {
      amount: moneyValue(l, p, 'amountMinor'),
      bookings:
        Number(str(p, 'bookingCount', '0')) === 1
          ? t(l, 'emails.PAYOUT_READY.oneBooking')
          : t(l, 'emails.PAYOUT_READY.manyBookings', { count: str(p, 'bookingCount', '0') }),
      events: str(p, 'eventTitles', t(l, 'emails.PAYOUT_READY.yourEvents')),
    };
    return {
      subject: t(l, 'emails.PAYOUT_READY.subject', values),
      body: t(l, 'emails.PAYOUT_READY.body', values),
    };
  },

  [NotificationType.PAYOUT_PAID]: (l, p) => {
    /*
      A payment recorded as already made outside the console (PhonePe, UPI, NEFT...) carries
      `methodCode`. It must not say "paid to your bank account ... can take a working day": it
      has already arrived, possibly not in a bank account, and no transfer will follow.
    */
    const code = str(p, 'methodCode');
    if (code || str(p, 'method')) {
      // "Other" names nothing, so the sentence leaves the method out rather than say "by Other".
      const known = ['UPI', 'PHONEPE', 'NEFT', 'IMPS', 'RTGS', 'BANK_TRANSFER'];
      const method =
        code === 'OTHER'
          ? ''
          : known.includes(code)
            ? t(l, `emails.PAYOUT_PAID.methods.${code}`)
            : str(p, 'method');
      const values = {
        amount: moneyValue(l, p, 'amountMinor'),
        method: optional(l, 'payoutMethod', { method }),
        reference: optional(l, 'externalPayoutReference', { reference: str(p, 'reference') }),
      };
      return {
        subject: t(l, 'emails.PAYOUT_PAID.subject', values),
        body: t(l, 'emails.PAYOUT_PAID.bodyExternal', values),
      };
    }
    const values = {
      amount: moneyValue(l, p, 'amountMinor'),
      reference: optional(l, 'payoutReference', { reference: str(p, 'reference') }),
    };
    return {
      subject: t(l, 'emails.PAYOUT_PAID.subject', values),
      body: t(l, 'emails.PAYOUT_PAID.body', values),
    };
  },

  [NotificationType.PAYOUT_ACCOUNT_UPDATED]: (l, p) => {
    const change = str(p, 'change', 'SAVED').toLowerCase();
    const kind = ['verified', 'rejected', 'confirmed', 'disputed'].includes(change)
      ? change
      : 'saved';
    const raw = p.changedFields;
    const names = Array.isArray(raw) ? raw.map(String) : [];
    const changes = names.map((n) => t(l, `emails.PAYOUT_ACCOUNT_UPDATED.fields.${n}`)).join(', ');
    const values = {
      currency: currencyName(l, str(p, 'currency')),
      bank: str(p, 'bankName'),
      last4: str(p, 'accountLast4'),
      changes,
      reason: optional(l, 'reason', { reason: cleanReason(str(p, 'reason')) }),
    };
    return {
      subject: t(l, `emails.PAYOUT_ACCOUNT_UPDATED.${kind}.subject`, values),
      body: t(l, `emails.PAYOUT_ACCOUNT_UPDATED.${kind}.body`, values),
    };
  },

  /*
    The staff copy of a bank account save: it is waiting for a check, and the one person who must
    not do that check is named. Masked like the owners' copy - the payload has no field that
    could hold a full number, so this cannot print one.
  */
  [NotificationType.PAYOUT_ACCOUNT_AWAITING_VERIFICATION]: (l, p) => {
    const raw = p.changedFields;
    const names = Array.isArray(raw) ? raw.map(String) : [];
    const changes = names.map((n) => t(l, `emails.PAYOUT_ACCOUNT_UPDATED.fields.${n}`)).join(', ');
    const values = {
      organization: str(p, 'organizationName', t(l, 'emails.fragments.anOrganization')),
      currency: currencyName(l, str(p, 'currency')),
      bank: str(p, 'bankName'),
      last4: str(p, 'accountLast4'),
      changes: changes || t(l, 'emails.PAYOUT_ACCOUNT_UPDATED.fields.initial'),
      savedBy: str(p, 'savedByEmail', t(l, 'emails.fragments.notProvided')),
    };
    return {
      subject: t(l, 'emails.PAYOUT_ACCOUNT_AWAITING_VERIFICATION.subject', values),
      body: t(l, 'emails.PAYOUT_ACCOUNT_AWAITING_VERIFICATION.body', values),
    };
  },

  /*
    A fee schedule waits for a second person, or was rolled back alone and waits for review.
    Names the person who may not approve it, like the bank-account queue.
  */
  [NotificationType.FEE_SCHEDULE_AWAITING_APPROVAL]: (l, p) => {
    const kind =
      (
        {
          EMERGENCY_ROLLBACK: 'rollback',
          // Event and organizer fee overrides (platform fee policies) use the same queue.
          POLICY_SUBMITTED: 'policySubmitted',
          POLICY_DEACTIVATION: 'policyDeactivation',
          POLICY_EMERGENCY_DEACTIVATED: 'policyEmergency',
        } as Record<string, string>
      )[str(p, 'kind')] ?? 'submitted';
    const note = str(p, 'note');
    const values = {
      currency: str(p, 'currency'),
      target: str(p, 'target', t(l, 'emails.fragments.notProvided')),
      actor: str(p, 'actorEmail', t(l, 'emails.fragments.anAdministrator')),
      // Mid-sentence ("...: {actorInline} cannot"): lower case, and says who is meant.
      actorInline: str(p, 'actorEmail', t(l, 'emails.fragments.theSubmitter')),
      version: str(p, 'version', ''),
      restored: str(p, 'restoredVersion', ''),
      note: note ? t(l, 'emails.FEE_SCHEDULE_AWAITING_APPROVAL.note', { note }) : '',
    };
    return {
      subject: t(l, `emails.FEE_SCHEDULE_AWAITING_APPROVAL.${kind}.subject`, values),
      body: t(l, `emails.FEE_SCHEDULE_AWAITING_APPROVAL.${kind}.body`, values),
    };
  },

  [NotificationType.FEE_SCHEDULE_DECIDED]: (l, p) => {
    const approved = str(p, 'decision') === 'APPROVED';
    const subject = str(p, 'subject');
    const decision =
      subject === 'POLICY'
        ? approved
          ? 'policyApproved'
          : 'policyRejected'
        : subject === 'POLICY_DEACTIVATION'
          ? approved
            ? 'deactivationApproved'
            : 'deactivationRejected'
          : approved
            ? 'approved'
            : 'rejected';
    const note = str(p, 'note');
    const values = {
      currency: str(p, 'currency'),
      target: str(p, 'target', t(l, 'emails.fragments.notProvided')),
      decider: str(p, 'deciderEmail', t(l, 'emails.fragments.anAdministrator')),
      version: str(p, 'version', ''),
      note: note ? t(l, 'emails.FEE_SCHEDULE_DECIDED.note', { note }) : '',
    };
    return {
      subject: t(l, `emails.FEE_SCHEDULE_DECIDED.${decision}.subject`, values),
      body: t(l, `emails.FEE_SCHEDULE_DECIDED.${decision}.body`, values),
    };
  },

  /*
    The reason is the admin's own words and is the whole point of the message: "paused" alone
    sends the organizer straight to support to ask why. It is required by the console, but an
    older caller may omit it, so it is optional here like the rejection note.
  */
  [NotificationType.EVENT_PAUSED_BY_ADMIN]: (l, p) => {
    const event = str(p, 'eventTitle', t(l, 'emails.fragments.yourEvent'));
    return {
      subject: t(l, 'emails.EVENT_PAUSED_BY_ADMIN.subject', { event }),
      body: t(l, 'emails.EVENT_PAUSED_BY_ADMIN.body', {
        event,
        // The fragment ends the sentence itself; a reason typed with a full stop read "us..".
        reason: optional(l, 'reason', { reason: cleanReason(str(p, 'reason')) }),
      }),
    };
  },

  /*
    Who pays the processing fee on the refunds, and why: the organizer's fault (b), ETicketsGo
    (c, or d with ETicketsGo chosen), or the organizer by the admin's choice (d). The buyers are
    refunded in full in every case, and the body says so.
  */
  [NotificationType.EVENT_CANCELLED_BY_ADMIN]: (l, p) => {
    const event = str(p, 'eventTitle', t(l, 'emails.fragments.yourEvent'));
    const date = str(p, 'date');
    const cost =
      str(p, 'costBearer') === 'PLATFORM'
        ? 'costPlatform'
        : str(p, 'responsibility') === 'ADMIN_ORGANIZER_FAULT'
          ? 'costOrganizerFault'
          : 'costOrganizerOther';
    return {
      subject: t(l, 'emails.EVENT_CANCELLED_BY_ADMIN.subject', { event }),
      body: t(l, 'emails.EVENT_CANCELLED_BY_ADMIN.body', {
        event,
        when: date ? t(l, 'emails.EVENT_CANCELLED_BY_ADMIN.when', { date }) : '',
        reason: optional(l, 'reason', { reason: cleanReason(str(p, 'reason')) }),
        cost: t(l, `emails.EVENT_CANCELLED_BY_ADMIN.${cost}`),
      }),
    };
  },

  [NotificationType.EVENT_RESUMED_BY_ADMIN]: (l, p) => {
    const event = str(p, 'eventTitle', t(l, 'emails.fragments.yourEvent'));
    return {
      subject: t(l, 'emails.EVENT_RESUMED_BY_ADMIN.subject', { event }),
      body: t(l, 'emails.EVENT_RESUMED_BY_ADMIN.body', { event }),
    };
  },

  /*
    Dunning. One type, three stages: the first failure (features kept while the provider
    retries), retries over (grace, with the date the plan ends), and grace about to end. The
    deadline is a date, pre-formatted by the producer, because it is the one fact to act on.
  */
  [NotificationType.BILLING_PAYMENT_FAILED]: (l, p) => {
    const raw = str(p, 'stage', 'PAST_DUE');
    const deadline = dateValue(l, str(p, 'deadline'));
    // The grace wording names the day the plan ends. Without that day it would read "ends on -",
    // so it says what the past-due wording says instead, which names no date.
    const stage = (raw === 'GRACE' || raw === 'GRACE_ENDING') && deadline ? raw : 'PAST_DUE';
    const values = {
      plan: str(p, 'planName', t(l, 'emails.BILLING_PAYMENT_FAILED.yourPlan')),
      deadline,
    };
    return {
      subject: t(l, `emails.BILLING_PAYMENT_FAILED.${stage}.subject`, values),
      body: t(l, `emails.BILLING_PAYMENT_FAILED.${stage}.body`, values),
    };
  },

  /*
    Money that reached us after its booking ended (2026-11-25). One type, four stages; the
    refund reference is printed whenever there is one, because it is what a bank traces.
  */
  [NotificationType.LATE_PAYMENT_UPDATE]: (l, p) => {
    const raw = str(p, 'stage', 'RECEIVED');
    const stage =
      raw === 'REFUND_INITIATED' || raw === 'REFUND_COMPLETED' || raw === 'REFUND_DELAYED'
        ? raw
        : 'RECEIVED';
    const refundId = str(p, 'refundId').trim();
    const values = {
      event: str(p, 'eventTitle', '-'),
      amount: moneyValue(l, p, 'amountMinor'),
      refund: refundId ? t(l, 'emails.LATE_PAYMENT_UPDATE.refundRef', { refundId }) : '',
    };
    return {
      subject: t(l, `emails.LATE_PAYMENT_UPDATE.${stage}.subject`, values),
      body: t(l, `emails.LATE_PAYMENT_UPDATE.${stage}.body`, values),
    };
  },

  /*
    A payout released to the organizer's bank. The producer sends no currency, so the amount
    is only named when one is there: INR is not a safe guess for a US organizer.
  */
  [NotificationType.SETTLEMENT_RELEASED]: (l, p) => ({
    subject: t(l, 'emails.SETTLEMENT_RELEASED.subject'),
    body: t(l, 'emails.SETTLEMENT_RELEASED.body', {
      amount:
        str(p, 'amountMinor').trim() !== '' && str(p, 'currency').trim() !== ''
          ? t(l, 'emails.fragments.amountOf', { amount: moneyValue(l, p, 'amountMinor') })
          : '',
    }),
  }),

  /* A settlement transfer that did not complete. Goes to admins, who need the cause in words. */
  [NotificationType.TRANSFER_FAILED]: (l, p) => ({
    subject: t(l, 'emails.TRANSFER_FAILED.subject'),
    body: t(l, 'emails.TRANSFER_FAILED.body', { reason: transferFailureReason(l, p) }),
  }),

  [NotificationType.PAYMENT_DISPUTE_OPENED]: (l) => ({
    subject: t(l, 'emails.PAYMENT_DISPUTE_OPENED.subject'),
    body: t(l, 'emails.PAYMENT_DISPUTE_OPENED.body'),
  }),

  [NotificationType.PAYMENT_DISPUTE_CLOSED]: (l) => ({
    subject: t(l, 'emails.PAYMENT_DISPUTE_CLOSED.subject'),
    body: t(l, 'emails.PAYMENT_DISPUTE_CLOSED.body'),
  }),

  /*
    The support mailbox's copy of a form message. Composed in support-request.ts, which the
    email view also reads, so the text part and the HTML part name the same facts.
  */
  [NotificationType.SUPPORT_REQUEST_RECEIVED]: (l, p) => supportRequestText(l, p),

  /*
    "We have your message", to whoever wrote. It repeats NONE of what they wrote: the address
    is whatever was typed into a public form, and a mail that echoed the message would let a
    stranger send any text they liked to anybody, under our name.
  */
  [NotificationType.SUPPORT_REQUEST_ACKNOWLEDGED]: (l, p) => ({
    subject: t(l, 'emails.SUPPORT_REQUEST_ACKNOWLEDGED.subject', {
      reference: str(p, 'reference'),
    }),
    body: t(l, 'emails.SUPPORT_REQUEST_ACKNOWLEDGED.body', {
      email: str(p, 'email'),
      reference: str(p, 'reference'),
    }),
  }),

  /*
    "How was it?" The sentence names the event and, when known, the organizer; the five rating
    links and the unsubscribe link are laid out by the email view, never put in the sentence.
  */
  [NotificationType.FEEDBACK_REQUEST]: (l, p) => {
    const event = str(p, 'eventTitle', t(l, 'emails.fragments.yourEvent'));
    const organizer = str(p, 'organizationName').trim();
    return {
      subject: t(l, 'emails.FEEDBACK_REQUEST.subject', { event }),
      body: organizer
        ? t(l, 'emails.FEEDBACK_REQUEST.bodyWithOrganizer', { event, organizer })
        : t(l, 'emails.FEEDBACK_REQUEST.body', { event }),
    };
  },

  /*
    An administrator's own words to one person, already merged with their name by the sender
    (retention/admin-message.service.ts). Nothing is added to the sentence: the layout carries the
    branding, the footer says who wrote and why.
  */
  /*
    "New from {organizer}": the fixed words from push-content.ts, never anything else. Push only;
    the browser push reads subject and body, so they are the same two lines the phone shows.
  */
  [NotificationType.ORGANIZER_ANNOUNCEMENT]: (l, p) => {
    const { title, body } = announcementText(p, l);
    return { subject: title, body };
  },

  [NotificationType.ADMIN_MESSAGE]: (l, p) => ({
    subject: str(p, 'subject', t(l, 'emails.ADMIN_MESSAGE.subject')),
    body: str(p, 'body', t(l, 'emails.ADMIN_MESSAGE.body')),
  }),

  /*
    Yesterday's sales. The subject names the day (the organization's own calendar day, sent as
    YYYY-MM-DD); the sentence lists each event so the in-app inbox is complete without the email's
    table.
  */
  [NotificationType.ORGANIZER_DAILY_SALES_SUMMARY]: (l, p) => {
    const day = dateValue(l, str(p, 'day'));
    const lines = salesSummaryLines(l, p)
      .map((line) => `${line.eventTitle}: ${line.detail}`)
      .join('; ');
    return {
      subject: t(l, 'emails.ORGANIZER_DAILY_SALES_SUMMARY.subject', { day }),
      body: t(l, 'emails.ORGANIZER_DAILY_SALES_SUMMARY.body', {
        day,
        lines,
        organization: str(
          p,
          'organizationName',
          t(l, 'emails.ORGANIZER_DAILY_SALES_SUMMARY.yourOrganization'),
        ),
      }),
    };
  },

  [NotificationType.EVENT_REJECTED]: (l, p) => {
    const event = str(p, 'eventTitle', t(l, 'emails.fragments.yourEvent'));
    return {
      subject: t(l, 'emails.EVENT_REJECTED.subject', { event }),
      body: t(l, 'emails.EVENT_REJECTED.body', {
        event,
        reason: optional(l, 'reason', { reason: cleanReason(str(p, 'reason')) }),
      }),
    };
  },
};

@Injectable()
export class NotificationTemplateService {
  /**
   * Whether a type has a real template, or would fall back to the generic one. The
   * notification centre asks so it can title an untemplated card in words rather than show
   * the enum name and a JSON blob to an organizer.
   */
  hasTemplate(type: NotificationType): boolean {
    return Boolean(BUILDERS[type]);
  }

  render(type: NotificationType, locale: string, payload: Payload): RenderedTemplate {
    /*
      An unknown locale renders in the default rather than throwing.

      This is reached from the scheduled dispatcher reading rows written months earlier, and
      a locale that has since been retired must not stop somebody's booking confirmation.
    */
    const target: Locale = isLocale(locale) ? locale : DEFAULT_LOCALE;
    const build = BUILDERS[type];
    if (build) return build(target, payload);
    /*
      An unmapped type still says a notification arrived, in plain words.

      This fires only when a NotificationType has no builder, which is a developer error, not
      a customer situation. It used to print the payload as JSON so the error was visible, and
      that put internal ids and raw fields in front of a customer. The error is still visible
      where it belongs: `hasTemplate` is false, and the preview script and the spec that walks
      every type fail the build for a type with no builder.
    */
    return {
      subject: t(target, 'emails.generic.subject'),
      body: t(target, 'emails.generic.body'),
    };
  }
}
