import { NotificationType } from '@eticketsgo/shared-types';
import { DEFAULT_LOCALE, isLocale, t, type Locale } from '@eticketsgo/i18n';
import { messageClassOf } from '../message-class';
import { moneyValue, whenValue } from './notification-template.service';
import { safeHref, type EmailRow, type EmailView } from './email-html';
import { supportMessage, supportReplyLine, supportRequestRows } from './support-request';
import { entityForPayload, operatorLine } from '../../common/operator-line';
import { isReviewEmail, reviewCta, reviewLead, reviewRows } from './review-email';
import { emailPanel } from './email-panels';

/**
 * What each email SHOWS, as opposed to what it says.
 *
 * ── WHY THE COPY IS NOT REWRITTEN HERE ─────────────────────────────────────────────
 * The sentence a message makes is already written once, in the shared catalogue, and it has
 * to keep working for SMS, push and the in-app list where there is no layout at all. So this
 * does not write new wording per channel. It takes the sentence the catalogue produced and
 * decides how an EMAIL presents it: which facts deserve their own row, what the one button
 * says, and why the reader is being told they got this.
 *
 * ── THE LINK MOVES OUT OF THE SENTENCE ─────────────────────────────────────────────
 * A plain-text message has to carry its link inline ("Open your tickets: https://..."), and
 * in an HTML mail that reads as a wall of URL in the middle of a paragraph. The URL is lifted
 * out into the button, and the paragraph keeps the words. The address is still printed under
 * the button, so nothing is hidden from a reader who wants to see where it goes.
 */
type Payload = Record<string, unknown>;

/** A payload field as trimmed text, or '' when it is absent. */
function field(p: Payload, key: string): string {
  const value = p[key];
  return value === undefined || value === null ? '' : String(value).trim();
}

/**
 * A message shows EITHER a sentence OR a lead and a panel of facts. Never both.
 *
 * The catalogue sentence is written for SMS and the in-app list, where there is no panel, so
 * it names every fact itself. Printing it above a panel that repeats those facts is how the
 * first draft of this layout read: "2 tickets confirmed for X on 29 Sept, 9:00 pm. Seats A1,
 * A2. Booking reference ETG-..." followed immediately by Event / When / Seats / Booking
 * reference.
 *
 * So the panel is for the messages that are mostly FACTS - a confirmation, a reminder - and
 * their sentence is replaced by a short lead. Every other message keeps its sentence, because
 * it carries something no panel can: why a payment failed, that a refund is coming, that the
 * organizer has not decided yet. Repeating a fact is untidy; dropping one of those is a worse
 * mail.
 *
 * Two of them must also show LESS than they know:
 *
 *  - GUEST_BOOKING_ACCESS goes to an address somebody typed at a "find my booking" form.
 *    Nothing has proved they are the buyer yet, so naming the show would tell whoever reads
 *    that inbox what was bought. The catalogue copy already refuses to; so does this.
 *  - The password messages carry no booking facts at all. A row of unrelated detail in a
 *    security mail is noise where somebody is deciding whether the mail is genuine.
 */
const ROW_FIELDS: Partial<Record<NotificationType, readonly string[]>> = {
  [NotificationType.BOOKING_CONFIRMED]: ['eventTitle', 'when', 'seats', 'reference'],
  [NotificationType.EVENT_REMINDER]: ['eventTitle', 'when', 'seats', 'reference'],
  /*
    The review page. Its sentence named the organizer in running text, and an organizer called
    "Crochett.and.co" reads to Gmail as a web address: the name became a link to a domain that
    does not resolve, and the reviewer's one click from the mail went nowhere. As rows, each
    name is OUR link - the event and the organizer in the admin console - and nothing in the
    mail points at a website the organizer typed.
  */
  [NotificationType.EVENT_SUBMITTED]: ['eventTitle', 'organizationName'],
};

/**
 * The payload field holding the link for a row, where a row is a link. Producers build these
 * from this deployment's own console URL; `safeHref` is still the last check.
 */
const ROW_LINK_FIELDS: Partial<Record<NotificationType, Readonly<Record<string, string>>>> = {
  [NotificationType.EVENT_SUBMITTED]: { eventTitle: 'link', organizationName: 'organizationLink' },
};

/**
 * What the one button says.
 *
 * One button, never two. A message with two equal actions has no primary action, and the
 * reader has to work out which one they came for.
 */
const CTA_KEY: Partial<Record<NotificationType, string>> = {
  [NotificationType.BOOKING_CONFIRMED]: 'viewTickets',
  [NotificationType.GUEST_BOOKING_ACCESS]: 'viewTickets',
  [NotificationType.EVENT_REMINDER]: 'viewTickets',
  [NotificationType.TICKET_TRANSFERRED]: 'viewTickets',
  [NotificationType.PASSWORD_RESET_REQUESTED]: 'resetPassword',
  [NotificationType.PAYMENT_FAILED]: 'completePayment',
  [NotificationType.SHOW_CHANGED]: 'viewBooking',
  [NotificationType.SHOW_CANCELLED]: 'viewBooking',
  [NotificationType.BOOKING_CANCELLED]: 'viewBooking',
  [NotificationType.REFUND_REQUESTED]: 'viewBooking',
  [NotificationType.REFUND_COMPLETED]: 'viewBooking',
  [NotificationType.TICKET_CHECKED_IN]: 'viewBooking',
  [NotificationType.ORGANIZATION_REGISTERED]: 'openConsole',
  [NotificationType.ORGANIZER_DAILY_SALES_SUMMARY]: 'openReports',
  [NotificationType.ORGANIZATION_APPROVED]: 'openConsole',
  [NotificationType.ORGANIZATION_REJECTED]: 'openConsole',
  [NotificationType.ORGANIZATION_CHANGES_REQUESTED]: 'openConsole',
  [NotificationType.EVENT_SUBMITTED]: 'reviewEvent',
  [NotificationType.EVENT_LIFECYCLE_CHANGED]: 'openAdminEvent',
  [NotificationType.PAYOUT_ACCOUNT_AWAITING_VERIFICATION]: 'openConsole',
  [NotificationType.FEE_SCHEDULE_AWAITING_APPROVAL]: 'openConsole',
  [NotificationType.FEE_SCHEDULE_DECIDED]: 'openConsole',
  [NotificationType.EVENT_APPROVED]: 'openConsole',
  [NotificationType.EVENT_REJECTED]: 'openConsole',
  [NotificationType.EVENT_NOT_SELLABLE]: 'openConsole',
  [NotificationType.EVENT_PAUSED_BY_ADMIN]: 'openConsole',
  [NotificationType.EVENT_RESUMED_BY_ADMIN]: 'openConsole',
  [NotificationType.EVENT_CANCELLED_BY_ADMIN]: 'openConsole',
  [NotificationType.BILLING_PAYMENT_FAILED]: 'openConsole',
  [NotificationType.ATTENDEE_INVITED]: 'openInvitation',
  [NotificationType.TEAM_INVITATION]: 'openInvitation',
  [NotificationType.SUPPORT_REQUEST_RECEIVED]: 'openSupportItem',
};

/** The messages that carry an online event's join link to its holder. */
export const JOIN_LINK_TYPES: ReadonlySet<NotificationType> = new Set([
  NotificationType.BOOKING_CONFIRMED,
  NotificationType.EVENT_REMINDER,
]);

/** Why the reader got this mail, where the general "booking or account action" is not true. */
const WHY_KEY: Partial<Record<NotificationType, string>> = {
  [NotificationType.FEEDBACK_REQUEST]: 'whyFeedback',
  [NotificationType.ADMIN_MESSAGE]: 'whyAdminMessage',
  [NotificationType.ORGANIZER_DAILY_SALES_SUMMARY]: 'whySalesSummary',
  [NotificationType.SUPPORT_REQUEST_RECEIVED]: 'whySupportInbox',
  [NotificationType.SUPPORT_REQUEST_ACKNOWLEDGED]: 'whySupport',
};

/**
 * Terms and Privacy, on the same storefront origin as the help link (which `redirectUrl` has
 * already checked against this deployment's own hosts), in the reader's language.
 */
function legalLinks(
  locale: Locale,
  helpUrl: string | null | undefined,
): { label: string; url: string }[] {
  const base = safeHref(helpUrl);
  if (!base) return [];
  const prefix = locale === DEFAULT_LOCALE ? '' : `/${locale}`;
  return [
    {
      label: t(locale, 'emails.layout.termsLabel'),
      url: new URL(`${prefix}/terms`, base).toString(),
    },
    {
      label: t(locale, 'emails.layout.privacyLabel'),
      url: new URL(`${prefix}/privacy`, base).toString(),
    },
  ];
}

/** Any http(s) URL in the sentence. The first is the one the message is about. */
const URL_PATTERN = /https?:\/\/[^\s<>"')]*[^\s<>"').,;:!?]/g;

/**
 * The sentence with its URLs taken out, tidied back into something that reads.
 *
 * Removing a URL leaves the punctuation around it: "Open your tickets: " with nothing after
 * the colon, or a double space where it sat mid-sentence. Both look like a broken template
 * to a reader, which is exactly the impression a transactional mail cannot afford.
 */
function withoutUrls(body: string): string {
  return (
    body
      .replace(URL_PATTERN, '')
      // "Open the link to view it: <url>" ends in a colon once the URL is gone. Close the sentence.
      .replace(/[ 	]*:[ 	]*$/, '.')
      .replace(/[ \t]*[:\-–—][ \t]*(?=(\.|$|\n))/g, '')
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/\s+([.,!?])/g, '$1')
      .trim()
  );
}

/** The row values a payload can actually supply, already formatted for the reader. */
function rowValue(locale: Locale, p: Payload, key: string): string {
  switch (key) {
    case 'when':
      return whenValue(locale, p);
    case 'amount':
      return p.amountMinor === undefined || p.amountMinor === null
        ? ''
        : moneyValue(locale, p, 'amountMinor');
    default:
      return field(p, key);
  }
}

/**
 * One message, ready to render.
 *
 * `siteUrl` is where "need help" points. It is passed in rather than read from config here so
 * that this stays a pure function - the thing that has to be true of every template renderer
 * if its output is to be testable without standing up an application.
 */
export function buildEmailView(input: {
  type: NotificationType;
  locale: string;
  subject: string;
  body: string;
  payload: Payload;
  /** The storefront's origin, for the help link in the footer. Null leaves it out. */
  helpUrl?: string | null;
  /**
   * An online event's join link, for a holder who is still entitled to it. Looked up by the
   * email channel at send time and passed here, never read from the payload: the payload is
   * stored, listed in the app and printed by the log transport. Shown only on the types in
   * JOIN_LINK_TYPES.
   */
  onlineAccess?: { joinUrl: string; instructions: string | null } | null;
}): EmailView {
  const locale: Locale = isLocale(input.locale) ? input.locale : DEFAULT_LOCALE;
  const payload = input.payload ?? {};
  const text = withoutUrls(input.body);

  /*
    The link the message is about. `payload.link` is what producers set, and the sentence is
    the fallback for a row queued before a producer started setting it. Both go through the
    same http(s) check: by this point `link-safety` has already dropped anything that is not
    on a host this deployment owns, and this is the second lock on that door.
  */
  const isSupportCopy = input.type === NotificationType.SUPPORT_REQUEST_RECEIVED;
  /*
    The support mailbox's copy takes its link from the payload ONLY. Its sentence quotes what a
    stranger typed, and falling back to "the first URL in the sentence" would turn a link in
    their message into our "Open in the admin console" button.
  */
  const linkFromBody = isSupportCopy ? '' : (input.body.match(URL_PATTERN)?.[0] ?? '');
  const href = safeHref(field(payload, 'link') || field(payload, 'url') || linkFromBody);
  const ctaKey = isReviewEmail(input.type)
    ? reviewCta(payload)
    : (CTA_KEY[input.type] ?? 'openLink');
  // A panel type is a lead type: the panel is what replaces the sentence.
  const lead = isReviewEmail(input.type)
    ? reviewLead(locale, payload)
    : ROW_FIELDS[input.type]
      ? t(locale, `emails.leads.${input.type}`)
      : null;

  const rowLinks = ROW_LINK_FIELDS[input.type] ?? {};
  let rows: EmailRow[] = (ROW_FIELDS[input.type] ?? [])
    .map((key) => ({
      label: t(locale, `emails.labels.${key}`),
      value: rowValue(locale, payload, key),
      ...(rowLinks[key] ? { url: safeHref(field(payload, rowLinks[key]!)) } : {}),
    }))
    .filter((row) => row.value !== '');
  // A reviewer's email adds what kind of review it is and what changed, after who and what.
  if (isReviewEmail(input.type)) rows = [...rows, ...reviewRows(locale, payload)];
  let paragraphs = lead ? [lead] : text ? [text] : [];
  let technical: EmailView['technical'] = null;
  /*
    A panel type shows its facts as rows under a short lead, and its ids as a "Reference" block
    at the end. With no facts in the payload there is nothing to put in a panel, and the
    sentence - which says what happened - is kept instead of a lead with no facts under it.
  */
  const panel = emailPanel(input.type, locale, payload);
  if (panel) {
    if (panel.rows.length > 0) {
      rows = panel.rows;
      paragraphs = panel.paragraphs;
    }
    if (panel.technical.length > 0) {
      technical = { title: t(locale, 'emails.layout.technicalTitle'), rows: panel.technical };
    }
  }
  /*
    The inbox preview: the one line somebody reads before deciding whether to open anything.
    Never the subject again - the subject is already on the line above it. For a panel
    message it is the lead plus the facts that identify the booking, which is how somebody
    finds the right mail in a list of five confirmations.
  */
  let preheader = [paragraphs[0] ?? lead ?? text, ...rows.slice(0, 2).map((row) => row.value)]
    .filter(Boolean)
    .join(' - ');
  let quoted: string[] | undefined;

  /*
    The join link, last among the facts and after the preheader is fixed, so it is never in the
    inbox preview. `safeHref` is the same https check every other link in an email passes; a link
    that fails it is left out rather than printed as text somebody might copy.
  */
  const joinUrl = input.onlineAccess ? safeHref(input.onlineAccess.joinUrl) : null;
  if (joinUrl && JOIN_LINK_TYPES.has(input.type)) {
    rows = [...rows, { label: t(locale, 'emails.labels.joinLink'), value: joinUrl, url: joinUrl }];
    const how = input.onlineAccess?.instructions?.trim();
    if (how) rows = [...rows, { label: t(locale, 'emails.labels.joinInstructions'), value: how }];
  }

  /*
    An administrator's letter: their paragraphs as written (a blank line starts a new one, a
    single line break is a space). Plain text only, escaped by the renderer like every other
    paragraph, so nothing typed in the console becomes markup or a link.
  */
  if (input.type === NotificationType.ADMIN_MESSAGE) {
    const blocks = String(input.body ?? '')
      .split(/\n\s*\n/)
      .map((block) => block.replace(/\s*\n\s*/g, ' ').trim())
      .filter(Boolean);
    if (blocks.length) {
      paragraphs = blocks;
      preheader = blocks[0];
    }
  }

  /*
    The support mailbox's copy is the one message that is BOTH facts and prose: who wrote and
    how to answer them, and then what they wrote, in their own words and their own line breaks.
    Neither repeats the other, so the rule above still holds. The message is quoted from the
    payload rather than the sentence, so a URL the sender typed stays visible as plain text.
  */
  if (isSupportCopy) {
    const { message, truncated } = supportMessage(payload);
    rows = supportRequestRows(locale, payload);
    paragraphs = [
      t(locale, 'emails.SUPPORT_REQUEST_RECEIVED.lead'),
      supportReplyLine(locale, payload),
    ];
    preheader = [supportReplyLine(locale, payload), message].filter(Boolean).join(' - ');
    quoted = message
      .split(/\n{2,}/)
      .map((block) => block.trim())
      .filter(Boolean)
      .concat(truncated ? [t(locale, 'emails.SUPPORT_REQUEST_RECEIVED.truncated')] : []);
  }

  /*
    "How was it?": five equal answers instead of one button, and a footer link that stops only
    these emails. The links were built by the producer from this deployment's own storefront;
    `safeHref` is still the last check, and a payload without them renders as plain text.
  */
  let choices: EmailView['choices'] = null;
  let unsubscribe: EmailView['unsubscribe'] = null;
  if (input.type === NotificationType.FEEDBACK_REQUEST) {
    const urls = Array.isArray(payload.ratingUrls) ? payload.ratingUrls : [];
    const items = urls
      .slice(0, 5)
      .map((raw, index) => ({
        label: t(locale, `emails.FEEDBACK_REQUEST.choice.${index + 1}`),
        title: t(locale, 'emails.FEEDBACK_REQUEST.choiceLabel', { rating: index + 1 }),
        url: safeHref(typeof raw === 'string' ? raw : '') ?? '',
      }))
      .filter((item) => item.url);
    if (items.length === 5) {
      choices = { prompt: t(locale, 'emails.FEEDBACK_REQUEST.choicesPrompt'), items };
    }
    const stop = safeHref(field(payload, 'unsubscribeUrl'));
    if (stop) unsubscribe = { label: t(locale, 'emails.layout.unsubscribeFeedback'), url: stop };
  }

  return {
    locale,
    subject: input.subject,
    preheader: preheader.slice(0, 160),
    heading: input.subject,
    paragraphs,
    rows,
    ...(quoted ? { quoted } : {}),
    ...(technical ? { technical } : {}),
    cta: href ? { label: t(locale, `emails.cta.${ctaKey}`), url: href } : null,
    footerNote: t(
      locale,
      WHY_KEY[input.type]
        ? `emails.layout.${WHY_KEY[input.type]}`
        : messageClassOf(input.type) === 'MARKETING'
          ? 'emails.layout.whyMarketing'
          : 'emails.layout.whyTransactional',
    ),
    help: input.helpUrl
      ? {
          prompt: t(locale, 'emails.layout.helpPrompt'),
          label: t(locale, 'emails.layout.helpLabel'),
          url: input.helpUrl,
        }
      : null,
    links: legalLinks(locale, input.helpUrl),
    ...(choices ? { choices } : {}),
    ...(unsubscribe ? { unsubscribe } : {}),
    legal: t(locale, 'emails.layout.legal', { year: new Date().getFullYear() }),
    /*
      The company, from what the message is about: its currency, else a country a producer
      set. A message about neither (a password reset) names both companies rather than guess.
    */
    operator: operatorLine(locale, entityForPayload(payload)),
  };
}
