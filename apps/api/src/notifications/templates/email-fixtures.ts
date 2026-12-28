import { NotificationType } from '@eticketsgo/shared-types';

/**
 * Made-up payloads, in the shape each producer really sends, for the email preview script and
 * for the specs that walk every notification type.
 *
 * Fiction on purpose: nothing here is a real customer, booking or bank account. The SHAPE is
 * the producer's. When a producer starts sending a new field, add it here and the preview shows
 * what the field looks like; when a new type is added, the spec fails until it has a payload.
 */
export type Payload = Record<string, unknown>;

export type Market = 'IN' | 'US';

const MARKETS = {
  IN: {
    currency: 'INR',
    timeZone: 'Asia/Kolkata',
    startsAt: '2026-09-29T15:30:00.000Z',
    previousStartsAt: '2026-09-29T13:00:00.000Z',
    heldUntil: '2026-09-29T09:45:00.000Z',
    eventTitle: 'Ilakathamafiliya',
    organizationName: 'Vijayawada Live',
    bankName: 'HDFC Bank',
    reference: 'ETG-IND-2026-000024',
    amountMinor: 129_900,
    payoutMinor: 4_875_000,
    deadline: '2026-12-20',
  },
  US: {
    currency: 'USD',
    timeZone: 'America/Boise',
    startsAt: '2026-09-30T02:00:00.000Z',
    previousStartsAt: '2026-09-30T01:00:00.000Z',
    heldUntil: '2026-09-29T20:45:00.000Z',
    eventTitle: 'Boise Jazz Night',
    organizationName: 'Treasure Valley Arts',
    bankName: 'First Interstate Bank',
    reference: 'ETG-USA-2026-000031',
    amountMinor: 8_500,
    payoutMinor: 312_500,
    deadline: '2026-12-20',
  },
} as const;

const SITE = 'https://qa.eticketsgo.com';
const CONSOLE = 'https://organizer-qa.eticketsgo.com/organizer';
const ADMIN = 'https://admin-qa.eticketsgo.com/admin';

/** One payload per type, for a market. Every type that has a builder has an entry. */
export function payloadsFor(market: Market): Record<NotificationType, Payload> {
  const m = MARKETS[market];
  const event = {
    eventTitle: m.eventTitle,
    startsAt: m.startsAt,
    timeZone: m.timeZone,
    reference: m.reference,
    currency: m.currency,
  };
  const booking = { ...event, bookingId: 'cmbookingexample', seats: 'A1, A2', tickets: 2 };
  const account = {
    currency: m.currency,
    bankName: m.bankName,
    accountLast4: '6789',
    version: 2,
  };
  const entries: Record<NotificationType, Payload> = {
    [NotificationType.BOOKING_CONFIRMED]: {
      ...booking,
      link: `${SITE}/account/bookings/cmbookingexample/tickets`,
      linkTo: 'ACCOUNT_TICKETS',
    },
    [NotificationType.GUEST_BOOKING_ACCESS]: { link: `${SITE}/booking/access/abc` },
    [NotificationType.PASSWORD_RESET_REQUESTED]: {
      link: `${SITE}/reset-password?token=example`,
      minutes: '30',
    },
    [NotificationType.EMAIL_VERIFICATION_CODE]: { code: '482913', minutes: '10' },
    [NotificationType.TEAM_INVITATION]: {
      inviterName: 'Asha Rao',
      organizationName: m.organizationName,
      role: 'a manager',
      link: `${CONSOLE}/accept-invitation?token=example`,
      days: '7',
    },
    [NotificationType.PASSWORD_CHANGED]: {},
    [NotificationType.PAYMENT_FAILED]: {
      ...event,
      bookingId: 'cmbookingexample',
      amountMinor: m.amountMinor,
      reason: 'CARD_DECLINED',
      heldUntil: m.heldUntil,
      link: `${SITE}/checkout/cmbookingexample`,
    },
    [NotificationType.EVENT_REMINDER]: {
      eventName: m.eventTitle,
      ...booking,
    },
    [NotificationType.SHOW_CHANGED]: {
      ...event,
      bookingId: 'cmbookingexample',
      previousStartsAt: m.previousStartsAt,
    },
    [NotificationType.SHOW_CANCELLED]: { ...event, bookingId: 'cmbookingexample' },
    [NotificationType.BOOKING_CANCELLED]: { ...event, bookingId: 'cmbookingexample' },
    [NotificationType.REFUND_COMPLETED]: {
      ...event,
      bookingId: 'cmbookingexample',
      refundId: 'cmrefundexample',
      amountMinor: m.amountMinor,
      stage: 'processing',
    },
    [NotificationType.REFUND_REQUESTED]: {
      reference: m.reference,
      bookingId: 'cmbookingexample',
      refundId: 'cmrefundexample',
      currency: m.currency,
      amountMinor: m.amountMinor,
    },
    [NotificationType.TICKET_CHECKED_IN]: {
      ticketId: 'cmticketexample',
      serial: 'TKT-9931',
      reference: m.reference,
      eventTitle: m.eventTitle,
      currency: m.currency,
    },
    [NotificationType.ATTENDEE_INVITED]: {
      ticketId: 'cmticketexample',
      kind: 'ASSIGN',
      token: 'raw',
      ref: m.reference,
      eventTitle: m.eventTitle,
      link: `${SITE}/tickets/accept?token=example`,
    },
    [NotificationType.ATTENDEE_ACCEPTED]: {
      ticketId: 'cmticketexample',
      attendee: 'friend@example.com',
      eventTitle: m.eventTitle,
    },
    [NotificationType.ATTENDEE_DECLINED]: { ticketId: 'cmticketexample', eventTitle: m.eventTitle },
    [NotificationType.TICKET_TRANSFERRED]: { ticketId: 'cmticketexample' },
    [NotificationType.SHARE_CREATED]: {
      permission: 'view',
      eventTitle: m.eventTitle,
      url: `${SITE}/share/example`,
      link: `${SITE}/share/example`,
    },
    [NotificationType.SHARE_VIEWED]: { ticketId: 'cmticketexample', permission: 'VIEW' },
    [NotificationType.SHARE_REVOKED]: { ticketId: 'cmticketexample' },
    [NotificationType.ORGANIZATION_REGISTERED]: {
      organizationId: 'cmorgexample',
      organizationName: m.organizationName,
      contactEmail: 'hello@example.org',
      registeredByUserId: 'cmuserexample',
      link: `${ADMIN}/organizations`,
    },
    [NotificationType.ORGANIZATION_APPROVED]: {
      organizationId: 'cmorgexample',
      organizationName: m.organizationName,
      reason: '',
      link: CONSOLE,
    },
    [NotificationType.ORGANIZATION_CHANGES_REQUESTED]: {
      organizationId: 'cmorgexample',
      organizationName: m.organizationName,
      corrections:
        'Your address: add your flat or house number. Payout setup: the account name must match your legal name.',
      link: `${CONSOLE}/onboarding`,
    },
    [NotificationType.ORGANIZATION_REJECTED]: {
      organizationId: 'cmorgexample',
      organizationName: m.organizationName,
      reason: 'We could not match the registered name to the documents you sent.',
      link: CONSOLE,
    },
    [NotificationType.EVENT_SUBMITTED]: {
      eventId: 'cmeventexample',
      eventTitle: m.eventTitle,
      organizationName: m.organizationName,
      reviewKind: 'NEW',
      previousStatus: 'DRAFT',
      submittedAt: '2026-12-12T13:03:00.000Z',
      revision: 'rev1',
      changeCount: null,
      changes: [],
      moreChanges: 0,
      recordedFields: [],
      // Single show, India: 20 Dec 2026, 6:00 pm - 8:00 pm IST.
      venueName: 'Ravindra Bharathi',
      venueCity: 'Hyderabad',
      timeZone: 'Asia/Kolkata',
      sessionCount: 1,
      sessions: [{ startsAt: '2026-12-20T12:30:00.000Z', endsAt: '2026-12-20T14:30:00.000Z' }],
      lastStartsAt: '2026-12-20T12:30:00.000Z',
      isFree: false,
      currency: 'INR',
      priceMinMinor: 29_500,
      priceMaxMinor: 49_000,
      link: `${ADMIN}/events/cmeventexample`,
      organizationLink: `${ADMIN}/organizations/cmorgexample`,
    },
    [NotificationType.EVENT_NOT_SELLABLE]: {
      eventId: 'cmeventexample',
      eventTitle: m.eventTitle,
      reason: 'The Balcony seat category has no ticket price (2 shows)',
      blockerCodes: 'NO_PRICE',
      link: `${CONSOLE}/events/cmeventexample`,
    },
    [NotificationType.EVENT_APPROVED]: {
      eventId: 'cmeventexample',
      eventTitle: m.eventTitle,
      reason: '',
      link: `${CONSOLE}/events`,
    },
    [NotificationType.EVENT_REJECTED]: {
      eventId: 'cmeventexample',
      eventTitle: m.eventTitle,
      reason: 'The poster is not licensed to this organizer.',
      link: `${CONSOLE}/events`,
    },
    /*
      An organizer deleted an approved event and it was archived (the PROD case that started
      this notice). Three dates, the first few listed, all at the venue's own time.
    */
    [NotificationType.EVENT_LIFECYCLE_CHANGED]: {
      action: 'ARCHIVED',
      eventId: 'cmeventexample',
      eventTitle: m.eventTitle,
      organizationId: 'cmorgexample',
      organizationName: m.organizationName,
      venueName: market === 'IN' ? 'Siddhartha Auditorium' : 'Egyptian Theatre',
      previousStatus: 'PUBLISHED',
      newStatus: 'ARCHIVED',
      actorUserId: 'cmuserexample',
      actorName: market === 'IN' ? 'Lakshmi Prasanna' : 'Dana Whitfield',
      actorRole: 'ORGANIZER_OWNER',
      reason: 'We moved the workshop to a new venue and will list it again there.',
      occurredAt: market === 'IN' ? '2026-09-20T05:15:13.000Z' : '2026-09-20T15:15:13.000Z',
      timeZone: m.timeZone,
      schedule: [
        { startsAt: m.startsAt, endsAt: m.startsAt },
        { startsAt: '2026-10-06T13:30:00.000Z', endsAt: '2026-10-06T16:30:00.000Z' },
      ],
      sessionCount: 3,
      link: `${ADMIN}/events/cmeventexample`,
      organizationLink: `${ADMIN}/organizers/cmorgexample`,
    },
    [NotificationType.EVENT_PAUSED_BY_ADMIN]: {
      eventId: 'cmeventexample',
      eventTitle: m.eventTitle,
      reason: 'Add the age limit and the venue address, then tell us.',
      link: `${CONSOLE}/events`,
    },
    [NotificationType.EVENT_RESUMED_BY_ADMIN]: {
      eventId: 'cmeventexample',
      eventTitle: m.eventTitle,
      reason: '',
      link: `${CONSOLE}/events`,
    },
    [NotificationType.EVENT_CANCELLED_BY_ADMIN]: {
      eventId: 'cmeventexample',
      eventTitle: m.eventTitle,
      reason: 'The venue withdrew the booking two days before the show.',
      responsibility: 'ADMIN_ORGANIZER_FAULT',
      costBearer: 'ORGANIZER',
      link: `${CONSOLE}/events`,
    },
    [NotificationType.PAYOUT_READY]: {
      payoutId: 'cmpayoutexample',
      amountMinor: m.payoutMinor,
      currency: m.currency,
      bookingCount: 38,
      eventTitles: `${m.eventTitle}, Open Mic Night and 2 more`,
      automatic: false,
    },
    [NotificationType.PAYOUT_PAID]: {
      payoutId: 'cmpayoutexample',
      amountMinor: m.payoutMinor,
      currency: m.currency,
      reference: market === 'IN' ? 'UTR2026092900123' : 'ACH-77120934',
    },
    [NotificationType.PAYOUT_ACCOUNT_UPDATED]: {
      ...account,
      change: 'SAVED',
      changedFields: ['accountNumber'],
    },
    [NotificationType.PAYOUT_ACCOUNT_AWAITING_VERIFICATION]: {
      ...account,
      accountId: 'cmaccountexample',
      organizationId: 'cmorgexample',
      organizationName: m.organizationName,
      changedFields: ['accountNumber', 'bankCode'],
      savedByEmail: 'owner@example.org',
      link: `${ADMIN}/payouts/bank-accounts`,
    },
    [NotificationType.FEE_SCHEDULE_AWAITING_APPROVAL]: {
      kind: 'SUBMITTED',
      draftId: 'cmdraftexample',
      decisionId: 'cmdecisionexample',
      currency: m.currency,
      actorEmail: 'finance@eticketsgo.example',
      note: 'Lower the booking fee for small events.',
      link: `${ADMIN}/settings/fees`,
    },
    [NotificationType.FEE_SCHEDULE_DECIDED]: {
      decision: 'APPROVED',
      decisionId: 'cmdecisionexample',
      draftId: 'cmdraftexample',
      currency: m.currency,
      deciderEmail: 'ops@eticketsgo.example',
      note: '',
      version: 7,
      link: `${ADMIN}/settings/fees`,
    },
    [NotificationType.BILLING_PAYMENT_FAILED]: {
      subscriptionId: 'cmsubscriptionexample',
      stage: 'GRACE',
      planName: 'Pro',
      periodEnd: '2026-11-30T00:00:00.000Z',
      deadline: m.deadline,
      link: `${CONSOLE}/billing`,
    },
    [NotificationType.LATE_PAYMENT_UPDATE]: {
      stage: 'REFUND_INITIATED',
      kind: 'LATE_CAPTURE',
      eventTitle: m.eventTitle,
      startsAt: m.startsAt,
      timeZone: m.timeZone,
      amountMinor: m.amountMinor,
      currency: m.currency,
      refundId: market === 'IN' ? 'rfnd_Qx81hLe2' : 're_3Qx81hLe2',
    },
    [NotificationType.SUPPORT_REQUEST_RECEIVED]: {
      reference: 'ETG-SUP-2026-000142',
      feedbackId: 'cmgsupportexample',
      kind: 'CONTACT',
      topic: '[Support] Website enquiry',
      message: 'I was charged twice.\n\nCan you check and refund one of them?',
      senderName: 'Asha Rao',
      replyTo: 'asha@example.com',
      accountEmail: '',
      organizationName: '',
      bookingReference: m.reference,
      link: `${ADMIN}/support?q=ETG-SUP-2026-000142`,
    },
    [NotificationType.SUPPORT_REQUEST_ACKNOWLEDGED]: {
      reference: 'ETG-SUP-2026-000142',
      feedbackId: 'cmgsupportexample',
      email: 'asha@example.com',
    },
    [NotificationType.ADMIN_MESSAGE]: {
      messageId: 'example-admin-message',
      recipientName: 'Asha',
      subject: 'About your booking',
      body: 'Hi Asha,\n\nThanks for writing to us. We have looked at your booking and the refund is on its way.\n\nThe ETicketsGo team',
    },
    [NotificationType.ORGANIZER_ANNOUNCEMENT]: {
      announcementId: 'cmannouncementexample',
      eventId: 'cmeventexample',
      eventSlug: 'example-event',
      eventTitle: m.eventTitle,
      organizerName: m.organizationName,
      startsAt: m.startsAt,
      timeZone: m.timeZone,
      url: `${SITE}/events/example-event?src=push`,
      source: 'push',
    },
    [NotificationType.ORGANIZER_DAILY_SALES_SUMMARY]: {
      organizationId: 'cmorgexample',
      organizationName: m.organizationName,
      day: '2026-12-14',
      link: `${CONSOLE}/events`,
      lines: [
        {
          eventTitle: m.eventTitle,
          tickets: 12,
          grossMinor: m.payoutMinor,
          refundsMinor: 0,
          currency: m.currency,
        },
        {
          eventTitle: 'Open Mic Night',
          tickets: 1,
          grossMinor: 2500,
          refundsMinor: 2500,
          currency: m.currency,
        },
      ],
    },
    [NotificationType.FEEDBACK_REQUEST]: {
      eventId: 'cmeventexample',
      eventTitle: m.eventTitle,
      organizationName: m.organizationName,
      ratingUrls: [1, 2, 3, 4, 5].map((n) => `${SITE}/feedback/example-token?rating=${n}`),
      unsubscribeUrl: `${SITE}/unsubscribe/example-token`,
    },
    [NotificationType.SETTLEMENT_RELEASED]: {
      settlementId: 'cmsettlementexample',
      amountMinor: m.payoutMinor,
      currency: m.currency,
      eventTitle: m.eventTitle,
    },
    [NotificationType.TRANSFER_FAILED]: {
      settlementId: 'cmsettlementexample',
      error: 'reversal-refused',
      amountMinor: m.payoutMinor,
      currency: m.currency,
      eventTitle: m.eventTitle,
      organizationName: m.organizationName,
    },
    [NotificationType.PAYMENT_DISPUTE_OPENED]: {
      disputeId: 'cmdisputeexample',
      organizationId: 'cmorgexample',
      bookingId: 'cmbookingexample',
      amountMinor: m.amountMinor,
      currency: m.currency,
      reference: m.reference,
      eventTitle: m.eventTitle,
      reason: 'fraudulent',
      stage: 'CHARGEBACK',
    },
    [NotificationType.PAYMENT_DISPUTE_CLOSED]: {
      disputeId: 'cmdisputeexample',
      organizationId: 'cmorgexample',
      bookingId: 'cmbookingexample',
      amountMinor: m.amountMinor,
      currency: m.currency,
      reference: m.reference,
      eventTitle: m.eventTitle,
      outcome: 'LOST',
    },
  };
  return entries;
}

/** Fields a producer may leave out. A sparse variant drops them all. */
const OPTIONAL_FIELDS = [
  'eventTitle',
  'eventName',
  'startsAt',
  'previousStartsAt',
  'timeZone',
  'seats',
  'tickets',
  'reference',
  'amountMinor',
  'currency',
  'bankName',
  'accountLast4',
  'organizationName',
  'reason',
  'note',
  'target',
  'actorEmail',
  'deciderEmail',
  'savedByEmail',
  'eventTitles',
  'bookingCount',
  'planName',
  'deadline',
  'contactEmail',
  'serial',
  'refundId',
  'attendee',
  'inviterName',
  'role',
  'days',
  'heldUntil',
  'ref',
  'buyerName',
  'changedFields',
  'version',
] as const;

export function sparse(payload: Payload): Payload {
  const out: Payload = { ...payload };
  for (const key of OPTIONAL_FIELDS) delete out[key];
  return out;
}

const LONG_EVENT =
  'The Grand Annual Vijayawada Classical Music and Dance Festival with Special Guest Artists from Across the Country, Evening Gala Performance';
const LONG_ORGANIZER =
  'Sri Venkateswara Cultural Association of Greater Vijayawada and the Krishna District Performing Arts Trust';

/** Names that are far longer than any layout was drawn for. */
export function longNames(payload: Payload): Payload {
  const out: Payload = { ...payload };
  for (const key of ['eventTitle', 'eventName']) if (key in out) out[key] = LONG_EVENT;
  if ('organizationName' in out) out.organizationName = LONG_ORGANIZER;
  if ('eventTitles' in out) out.eventTitles = `${LONG_EVENT}, ${LONG_ORGANIZER} Benefit Night`;
  if ('inviterName' in out) out.inviterName = LONG_ORGANIZER;
  if ('reason' in out && out.reason) out.reason = `${LONG_EVENT}. ${LONG_ORGANIZER}.`;
  return out;
}

const SPECIAL_EVENT = '<script>alert("hi")</script> Tom & Jerry\'s "Live" - తెలుగు సంగీత కచేరీ 🎭';

/** Markup, quotes, Telugu and emoji where names and reasons go. */
export function specialCharacters(payload: Payload): Payload {
  const out: Payload = { ...payload };
  for (const key of ['eventTitle', 'eventName']) if (key in out) out[key] = SPECIAL_EVENT;
  if ('organizationName' in out) out.organizationName = 'Café & <b>Co</b> "Live" తెలుగు';
  if ('reason' in out && out.reason) out.reason = SPECIAL_EVENT;
  if ('inviterName' in out) out.inviterName = "Zoë <Ana> O'Brien";
  if ('note' in out && out.note) out.note = '5% < 6% & "quoted"';
  return out;
}

/** The other shapes one type takes: stages, kinds, cash sales. Applied over the base payload. */
export const STAGE_VARIANTS: [NotificationType, string, Payload][] = [
  [
    NotificationType.PAYMENT_FAILED,
    'international-card',
    { reason: 'INTERNATIONAL_CARD_NOT_ACCEPTED' },
  ],
  [NotificationType.PAYMENT_FAILED, 'no-hold', { heldUntil: '' }],
  [NotificationType.SHOW_CANCELLED, 'free', { refundStatus: 'NOTHING_TO_REFUND' }],
  [NotificationType.SHOW_CANCELLED, 'cash', { paidInCash: true, amountMinor: 129_900 }],
  [
    NotificationType.SHOW_CANCELLED,
    'cash-organizer',
    {
      paidInCash: true,
      amountMinor: 129_900,
      cashRecipient: 'ORGANIZER',
      buyerName: 'Walk Counter Buyer',
    },
  ],
  [NotificationType.BOOKING_CANCELLED, 'free', { refundStatus: 'NOTHING_TO_REFUND' }],
  [NotificationType.REFUND_REQUESTED, 'show-cancelled', { showCancelled: true }],
  [NotificationType.REFUND_COMPLETED, 'completed', { stage: 'completed' }],
  [NotificationType.REFUND_COMPLETED, 'booking-ended', { stage: 'completed', bookingEnded: true }],
  [NotificationType.LATE_PAYMENT_UPDATE, 'received', { stage: 'RECEIVED', refundId: '' }],
  [NotificationType.LATE_PAYMENT_UPDATE, 'refund-completed', { stage: 'REFUND_COMPLETED' }],
  [NotificationType.LATE_PAYMENT_UPDATE, 'refund-delayed', { stage: 'REFUND_DELAYED' }],
  [NotificationType.PAYOUT_ACCOUNT_UPDATED, 'verified', { change: 'VERIFIED' }],
  [
    NotificationType.PAYOUT_ACCOUNT_UPDATED,
    'rejected',
    { change: 'REJECTED', reason: 'The account holder name does not match.' },
  ],
  [NotificationType.PAYOUT_ACCOUNT_UPDATED, 'confirmed', { change: 'CONFIRMED' }],
  [
    NotificationType.PAYOUT_ACCOUNT_UPDATED,
    'disputed',
    { change: 'DISPUTED', reason: 'This is not our account.' },
  ],
  [
    NotificationType.FEE_SCHEDULE_AWAITING_APPROVAL,
    'rollback',
    { kind: 'EMERGENCY_ROLLBACK', version: 8, restoredVersion: 6 },
  ],
  [
    NotificationType.FEE_SCHEDULE_AWAITING_APPROVAL,
    'policy',
    { kind: 'POLICY_SUBMITTED', target: 'Boise Jazz Night', currency: '' },
  ],
  [
    NotificationType.FEE_SCHEDULE_DECIDED,
    'rejected',
    { decision: 'REJECTED', note: 'Not before the festival.' },
  ],
  [
    NotificationType.FEE_SCHEDULE_DECIDED,
    'policy-approved',
    { subject: 'POLICY', target: 'Vijayawada Live', currency: '' },
  ],
  [
    NotificationType.PAYOUT_PAID,
    'external-upi',
    { methodCode: 'UPI', method: 'UPI', reference: 'UPI-4471992' },
  ],
  [NotificationType.BILLING_PAYMENT_FAILED, 'past-due', { stage: 'PAST_DUE', deadline: '' }],
  [NotificationType.BILLING_PAYMENT_FAILED, 'grace-ending', { stage: 'GRACE_ENDING' }],
  [
    NotificationType.TRANSFER_FAILED,
    'unknown-code',
    { error: 'Provider said: insufficient balance in route account' },
  ],
  [
    NotificationType.EVENT_SUBMITTED,
    'changes',
    { reviewKind: 'CHANGES', previousStatus: 'PUBLISHED' },
  ],
  [
    // Eight shows across the November daylight-saving change in New York, in dollars.
    NotificationType.EVENT_SUBMITTED,
    'multi-show-usa',
    {
      eventTitle: 'Hudson Winter Jazz Series',
      organizationName: 'Hudson Arts Collective',
      venueName: 'The Blue Room',
      venueCity: 'New York',
      timeZone: 'America/New_York',
      currency: 'USD',
      priceMinMinor: 2_500,
      priceMaxMinor: 6_000,
      sessionCount: 8,
      sessions: [
        ['2026-10-31T23:00:00.000Z', '2026-11-01T01:00:00.000Z'],
        ['2026-11-01T23:00:00.000Z', '2026-11-02T01:00:00.000Z'],
        ['2026-11-07T23:00:00.000Z', '2026-11-08T01:00:00.000Z'],
        ['2026-11-08T23:00:00.000Z', '2026-11-09T01:00:00.000Z'],
        ['2026-11-14T23:00:00.000Z', '2026-11-15T01:00:00.000Z'],
        ['2026-11-15T23:00:00.000Z', '2026-11-16T01:00:00.000Z'],
      ].map(([startsAt, endsAt]) => ({ startsAt, endsAt })),
      lastStartsAt: '2026-11-22T23:00:00.000Z',
    },
  ],
  [
    NotificationType.EVENT_SUBMITTED,
    'free',
    {
      eventTitle: 'Community Rangoli Morning',
      isFree: true,
      currency: undefined,
      priceMinMinor: undefined,
      priceMaxMinor: undefined,
    },
  ],
  [
    // A payload queued before the facts were carried: the plain rows it always had.
    NotificationType.EVENT_SUBMITTED,
    'older-payload',
    {
      previousStatus: undefined,
      submittedAt: undefined,
      changes: undefined,
      venueName: undefined,
      venueCity: undefined,
      timeZone: undefined,
      sessionCount: undefined,
      sessions: undefined,
      lastStartsAt: undefined,
      isFree: undefined,
      currency: undefined,
      priceMinMinor: undefined,
      priceMaxMinor: undefined,
    },
  ],
  [
    NotificationType.EVENT_LIFECYCLE_CHANGED,
    'cancelled',
    {
      action: 'CANCELLED',
      newStatus: 'CANCELLED',
      reason: 'The lead performer is unwell.',
      datesCancelled: 3,
    },
  ],
  [
    NotificationType.EVENT_LIFECYCLE_CHANGED,
    'show-cancelled',
    {
      action: 'SHOW_CANCELLED',
      newStatus: 'PUBLISHED',
      reason: 'The hall is closed for repairs that evening.',
      sessionId: 'cmsessionexample',
      startsAt: '2026-10-06T13:30:00.000Z',
    },
  ],
  [
    NotificationType.EVENT_LIFECYCLE_CHANGED,
    'rescheduled',
    {
      action: 'RESCHEDULED',
      newStatus: 'PUBLISHED',
      reason: '',
      actorRole: 'ORGANIZER_MANAGER',
      sessionId: 'cmsessionexample',
      // A US show moved across the November clock change: EDT before, EST after.
      timeZone: 'America/New_York',
      previousStartsAt: '2026-10-31T23:00:00.000Z',
      startsAt: '2026-11-07T23:00:00.000Z',
    },
  ],
  [
    NotificationType.EVENT_LIFECYCLE_CHANGED,
    'paused',
    { action: 'PAUSED', newStatus: 'PAUSED', reason: '', sessionCount: 1 },
  ],
];

/** Types whose email carries money or a time, so the US market matters for them. */
export const MONEY_OR_TIME_TYPES = new Set<NotificationType>([
  NotificationType.BOOKING_CONFIRMED,
  NotificationType.PAYMENT_FAILED,
  NotificationType.EVENT_REMINDER,
  NotificationType.SHOW_CHANGED,
  NotificationType.SHOW_CANCELLED,
  NotificationType.BOOKING_CANCELLED,
  NotificationType.REFUND_COMPLETED,
  NotificationType.REFUND_REQUESTED,
  NotificationType.PAYOUT_READY,
  NotificationType.PAYOUT_PAID,
  NotificationType.PAYOUT_ACCOUNT_UPDATED,
  NotificationType.PAYOUT_ACCOUNT_AWAITING_VERIFICATION,
  NotificationType.LATE_PAYMENT_UPDATE,
  NotificationType.SETTLEMENT_RELEASED,
  NotificationType.FEE_SCHEDULE_AWAITING_APPROVAL,
  NotificationType.FEE_SCHEDULE_DECIDED,
  NotificationType.EVENT_LIFECYCLE_CHANGED,
]);
