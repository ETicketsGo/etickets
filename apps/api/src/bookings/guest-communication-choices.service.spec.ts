import { GUEST_CHOICES_VERSION } from '@eticketsgo/shared-types';
import {
  GUEST_CHECKOUT_SOURCE,
  type GuestChoicesInput,
  GuestCommunicationChoicesService,
  guestChoicesSchema,
} from './guest-communication-choices.service';
import { CommunicationConsentService } from '../engagement/communication-consent.service';

const TOKEN = `anon_${'a'.repeat(43)}`;

function setup(
  opts: {
    booking?: Record<string, unknown> | null;
    proof?: 'BOUND' | 'UNBOUND' | null;
    wellFormed?: boolean;
    already?: { purpose: string }[];
    organizerStop?: boolean;
  } = {},
) {
  const booking =
    opts.booking === null
      ? null
      : {
          id: 'bk_1',
          status: 'CONFIRMED',
          buyerEmail: 'Guest.Buyer@Example.test',
          guestSessionHash: 'h',
          totalMinor: 2500,
          organizationId: 'org_1',
          event: { organization: { name: 'Treasure Valley Arts' } },
          ...(opts.booking ?? {}),
        };
  const tx = { marker: 'tx' };
  const prisma = {
    booking: { findFirst: jest.fn().mockResolvedValue(booking) },
    communicationConsent: { findMany: jest.fn().mockResolvedValue(opts.already ?? []) },
    $transaction: jest.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
  };
  const consent = {
    record: jest.fn().mockResolvedValue(undefined),
    organizerStopStands: jest.fn().mockResolvedValue(opts.organizerStop ?? false),
  };
  const sessions = { verify: jest.fn().mockResolvedValue('proof' in opts ? opts.proof : 'BOUND') };
  const anon = { isWellFormed: jest.fn().mockReturnValue(opts.wellFormed ?? true) };
  const service = new GuestCommunicationChoicesService(
    prisma as never,
    consent as never,
    sessions as never,
    anon as never,
  );
  return { service, prisma, consent, sessions, tx };
}

const BOTH: GuestChoicesInput = {
  feedbackRequests: true,
  organizerUpdates: true,
  wordingVersion: GUEST_CHOICES_VERSION,
  locale: 'en',
};
const CTX = { ipAddress: '203.0.113.9', userAgent: 'test-agent' };

describe('guest checkout email choices', () => {
  it('records each ticked box as a granted consent with its evidence', async () => {
    const { service, consent, tx } = setup();
    const result = await service.record('bk_1', TOKEN, BOTH, CTX);
    expect(result.recorded).toEqual(['FEEDBACK_REQUESTS', 'ORGANIZER_UPDATES']);
    expect(consent.record).toHaveBeenCalledTimes(2);

    const [subject, decision, context, passedTx] = consent.record.mock.calls[0];
    // The address comes from the booking, never from the request; no account.
    expect(subject).toEqual({ userId: null, email: 'Guest.Buyer@Example.test' });
    expect(decision).toEqual({
      purpose: 'FEEDBACK_REQUESTS',
      organizationId: null,
      granted: true,
    });
    expect(context).toMatchObject({
      source: GUEST_CHECKOUT_SOURCE,
      ipAddress: '203.0.113.9',
      userAgent: 'test-agent',
      // An unverified address must never undo an unsubscribe the owner of it made.
      liftSuppression: false,
      evidence: {
        bookingId: 'bk_1',
        wordingVersion: GUEST_CHOICES_VERSION,
        wordingText: 'Email me once after the event to ask how it was.',
        locale: 'en',
      },
    });
    expect(passedTx).toBe(tx);

    const [, organizerDecision, organizerContext] = consent.record.mock.calls[1];
    expect(organizerDecision).toEqual({
      purpose: 'ORGANIZER_UPDATES',
      organizationId: 'org_1',
      granted: true,
    });
    expect(organizerContext.evidence.wordingText).toBe(
      'Email me about new events from Treasure Valley Arts.',
    );
  });

  it('stores the French words when the boxes were shown in French', async () => {
    const { service, consent } = setup();
    await service.record('bk_1', TOKEN, { ...BOTH, organizerUpdates: false, locale: 'fr-CA' }, CTX);
    expect(consent.record.mock.calls[0][2].evidence).toMatchObject({
      locale: 'fr-CA',
      wordingText: "Envoyez-moi un courriel après l'événement pour me demander mon avis.",
    });
  });

  it('records only the box that was ticked, and nothing at all when none was', async () => {
    const one = setup();
    await one.service.record('bk_1', TOKEN, { ...BOTH, feedbackRequests: false }, CTX);
    expect(one.consent.record).toHaveBeenCalledTimes(1);
    expect(one.consent.record.mock.calls[0][1].purpose).toBe('ORGANIZER_UPDATES');

    const none = setup();
    const result = await none.service.record(
      'bk_1',
      TOKEN,
      { feedbackRequests: false, organizerUpdates: false, wordingVersion: GUEST_CHOICES_VERSION },
      CTX,
    );
    expect(result.recorded).toEqual([]);
    // An unticked box is not a "no": nothing is written, so nothing is withdrawn either.
    expect(none.consent.record).not.toHaveBeenCalled();
  });

  it('records a choice once per booking: a reload or retry adds nothing', async () => {
    const { service, consent } = setup({ already: [{ purpose: 'FEEDBACK_REQUESTS' }] });
    const result = await service.record('bk_1', TOKEN, BOTH, CTX);
    expect(result.recorded).toEqual(['ORGANIZER_UPDATES']);
    expect(consent.record).toHaveBeenCalledTimes(1);
  });

  it('records organizer news only on a PAID booking: a free one cannot sign a stranger up', async () => {
    const { service, consent } = setup({ booking: { totalMinor: 0 } });
    const result = await service.record('bk_1', TOKEN, BOTH, CTX);
    expect(result).toEqual({ recorded: ['FEEDBACK_REQUESTS'], notRecorded: ['ORGANIZER_UPDATES'] });
    expect(consent.record).toHaveBeenCalledTimes(1);
    expect(consent.record.mock.calls[0][1].purpose).toBe('FEEDBACK_REQUESTS');
  });

  it('does not override a standing organizer-news stop for this address (follow screen, unsubscribe)', async () => {
    const { service, consent } = setup({ organizerStop: true });
    const result = await service.record('bk_1', TOKEN, BOTH, CTX);
    expect(consent.organizerStopStands).toHaveBeenCalledWith(
      'Guest.Buyer@Example.test',
      'org_1',
      'ORGANIZER_UPDATES',
    );
    expect(result).toEqual({ recorded: ['FEEDBACK_REQUESTS'], notRecorded: ['ORGANIZER_UPDATES'] });
    expect(consent.record).toHaveBeenCalledTimes(1);
    expect(consent.record.mock.calls[0][1].purpose).toBe('FEEDBACK_REQUESTS');
  });

  it('records the organizer-news tick when there is no earlier stop', async () => {
    const { service, consent } = setup({ organizerStop: false });
    const result = await service.record('bk_1', TOKEN, BOTH, CTX);
    expect(result.recorded).toEqual(['FEEDBACK_REQUESTS', 'ORGANIZER_UPDATES']);
    expect(result.notRecorded).toEqual([]);
    expect(consent.record.mock.calls[1][1]).toMatchObject({
      purpose: 'ORGANIZER_UPDATES',
      organizationId: 'org_1',
      granted: true,
    });
  });

  it('loses a race on one choice quietly (unique booking + purpose), and keeps the other', async () => {
    const { service, consent } = setup();
    consent.record.mockRejectedValueOnce(Object.assign(new Error('unique'), { code: 'P2002' }));
    const result = await service.record('bk_1', TOKEN, BOTH, CTX);
    // The feedback row was written by the other request; ours stood down. Organizer news is ours.
    expect(result.recorded).toEqual(['ORGANIZER_UPDATES']);
  });

  it('does not swallow any other database error', async () => {
    const { service, consent } = setup();
    consent.record.mockRejectedValueOnce(Object.assign(new Error('down'), { code: 'P1001' }));
    await expect(service.record('bk_1', TOKEN, BOTH, CTX)).rejects.toThrow('down');
  });

  it('needs a well-formed checkout session (401)', async () => {
    const { service, consent } = setup({ wellFormed: false });
    await expect(service.record('bk_1', undefined, BOTH, CTX)).rejects.toMatchObject({
      status: 401,
    });
    expect(consent.record).not.toHaveBeenCalled();
  });

  it('answers 404 for an account booking or one that does not exist', async () => {
    const { service, prisma } = setup({ booking: null });
    await expect(service.record('bk_1', TOKEN, BOTH, CTX)).rejects.toMatchObject({ status: 404 });
    // Only guest bookings are looked at.
    expect(prisma.booking.findFirst.mock.calls[0][0].where).toEqual({ id: 'bk_1', userId: null });
  });

  it.each([['UNBOUND' as const], [null]])(
    'refuses a session that is not strictly bound to the booking (%s)',
    async (proof) => {
      const { service, consent } = setup({ proof });
      await expect(service.record('bk_1', TOKEN, BOTH, CTX)).rejects.toMatchObject({
        status: 403,
      });
      expect(consent.record).not.toHaveBeenCalled();
    },
  );

  it.each([['PENDING_PAYMENT'], ['CANCELLED'], ['EXPIRED'], ['REFUNDED']])(
    'refuses a booking that is not paid for (%s): a hold alone signs nobody up',
    async (status) => {
      const { service, consent } = setup({ booking: { status } });
      await expect(service.record('bk_1', TOKEN, BOTH, CTX)).rejects.toMatchObject({
        status: 409,
      });
      expect(consent.record).not.toHaveBeenCalled();
    },
  );

  it('refuses words it does not know, rather than store a consent it cannot explain', async () => {
    const { service, consent } = setup();
    await expect(
      service.record('bk_1', TOKEN, { ...BOTH, wordingVersion: 'guest-checkout/v999' }, CTX),
    ).rejects.toMatchObject({ status: 400 });
    expect(consent.record).not.toHaveBeenCalled();
  });

  it('takes no other field from the client (no email, no source, no booking)', () => {
    expect(guestChoicesSchema.safeParse({ ...BOTH, email: 'someone@else.test' }).success).toBe(
      false,
    );
    expect(guestChoicesSchema.safeParse({ ...BOTH, source: 'account' }).success).toBe(false);
    expect(guestChoicesSchema.safeParse(BOTH).success).toBe(true);
  });

  it('accepts only the languages the boxes are shown in', () => {
    expect(guestChoicesSchema.safeParse({ ...BOTH, locale: 'fr-CA' }).success).toBe(true);
    for (const locale of ['de', 'en-US', '<script>', 'x'.repeat(16)]) {
      expect(guestChoicesSchema.safeParse({ ...BOTH, locale }).success).toBe(false);
    }
  });
});

describe('CommunicationConsentService.record for a guest checkout choice', () => {
  function consentService() {
    const db = {
      communicationConsent: { create: jest.fn().mockResolvedValue({}) },
      organizerSuppression: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    const audit = {
      record: jest.fn().mockResolvedValue(undefined),
      recordInTransaction: jest.fn().mockResolvedValue(undefined),
    };
    const service = new CommunicationConsentService(
      db as never,
      audit as never,
      {} as never,
      {} as never,
    );
    return { service, db, audit };
  }

  const evidence = {
    bookingId: 'bk_1',
    wordingVersion: GUEST_CHOICES_VERSION,
    wordingText: 'Email me about new events from Treasure Valley Arts.',
    locale: 'en',
  };

  it('writes the booking, the words and the language on the row, and never lifts an unsubscribe', async () => {
    const { service, db, audit } = consentService();
    await service.record(
      { userId: null, email: 'guest@example.test' },
      { purpose: 'ORGANIZER_UPDATES', organizationId: 'org_1', granted: true },
      { source: 'guest-checkout', liftSuppression: false, evidence },
    );
    expect(db.communicationConsent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: null,
        organizationId: 'org_1',
        purpose: 'ORGANIZER_UPDATES',
        granted: true,
        source: 'guest-checkout',
        ...evidence,
      }),
    });
    // The row holds a hash, never the address.
    expect(JSON.stringify(db.communicationConsent.create.mock.calls[0][0])).not.toContain(
      'guest@example.test',
    );
    expect(db.organizerSuppression.updateMany).not.toHaveBeenCalled();
    // Audited, with the booking and the wording version, and no address.
    const entry = audit.record.mock.calls[0][0];
    expect(entry).toMatchObject({
      action: 'COMMUNICATION_CONSENT_GRANTED',
      metadata: {
        source: 'guest-checkout',
        bookingId: 'bk_1',
        wordingVersion: GUEST_CHOICES_VERSION,
      },
    });
    expect(JSON.stringify(entry)).not.toContain('guest@example.test');
  });

  it('answers a guest for one event from the ticks on bookings of THAT event only', async () => {
    const db = {
      communicationConsent: {
        findMany: jest.fn().mockResolvedValue([
          {
            purpose: 'FEEDBACK_REQUESTS',
            organizationId: null,
            channel: 'email',
            granted: true,
            source: 'guest-checkout',
            policyVersion: null,
            createdAt: new Date('2026-12-01'),
            bookingId: 'bk_event_a',
          },
        ]),
      },
      // Event B has no booking among the ticked ones.
      booking: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const service = new CommunicationConsentService(
      db as never,
      {} as never,
      {} as never,
      {} as never,
    );
    expect(await service.guestFeedbackForEvent('guest@example.test', 'ev_B')).toEqual({
      allowed: false,
      reason: 'NOT_OPTED_IN',
    });
    expect(db.booking.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['bk_event_a'] }, eventId: 'ev_B' },
      select: { id: true },
    });
    db.booking.findMany.mockResolvedValueOnce([{ id: 'bk_event_a' }]);
    expect(await service.guestFeedbackForEvent('guest@example.test', 'ev_A')).toEqual({
      allowed: true,
    });
  });

  it('still lifts an organizer unsubscribe for an opt-in from the person themselves (unchanged)', async () => {
    const { service, db } = consentService();
    await service.record(
      { userId: 'u_1', email: 'member@example.test' },
      { purpose: 'ORGANIZER_UPDATES', organizationId: 'org_1', granted: true },
      { source: 'follow' },
    );
    expect(db.organizerSuppression.updateMany).toHaveBeenCalled();
  });
});
