import {
  DATA_EXPORT_AUDIT_ACTION,
  EXPORTS_PER_HOUR,
  PersonalDataExportService,
  SECTION_LIMIT,
} from './personal-data-export.service';

/**
 * "Download my data" - the rules, against a recording Prisma double:
 *  - every query is scoped to the caller and names its columns; no forbidden column is ever
 *    selected (password hash, tokens, serial/nonce, push token, IPs, payment, refund reasons)
 *  - the file's keys are exactly the pinned list, so a new field needs a deliberate change here
 *  - the fourth export in an hour is refused, and every export writes one audit row first
 *  - guest bookings are matched only on a VERIFIED email
 * The real-database HTTP proof (401, another user's data, headers) is in
 * personal-data-export.http.integration-postgres.spec.ts.
 */

const FORBIDDEN_COLUMNS = [
  'passwordHash',
  'refreshTokens',
  'mfaCredential',
  'mfaRecoveryCodes',
  'passwordResetTokens',
  'emailVerificationCodes',
  'authHandoffs',
  'pushSubscriptions',
  'token',
  'serial',
  'nonce',
  'qrVersion',
  'vendorBarcode',
  'holderName',
  'holderEmail',
  'attendeePhone',
  'attendeeCustomFields',
  'payment',
  'providerRef',
  'providerIdempotencyKey',
  'providerAttempts',
  'reason',
  'manualReviewReason',
  'ipAddress',
  'userAgent',
  'subjectHash',
  'metadata',
  'auditLogs',
  'guestSessionHash',
  'idempotencyKey',
  'platformFeeBreakdown',
  'organizerFeeMinor',
];

function collectKeys(value: unknown, into: Set<string> = new Set()): Set<string> {
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      into.add(k);
      collectKeys(v, into);
    }
  }
  return into;
}

const T = new Date('2026-12-01T10:00:00.000Z');

function makePrisma(opts: { recentExports?: number; emailVerified?: boolean } = {}) {
  const calls: { model: string; args: any }[] = [];
  const rec =
    (model: string, result: unknown) =>
    async (args: any): Promise<any> => {
      calls.push({ model, args });
      return typeof result === 'function' ? (result as (a: any) => unknown)(args) : result;
    };
  const prisma = {
    auditLog: {
      count: rec('auditLog.count', opts.recentExports ?? 0),
      create: rec('auditLog.create', {}),
    },
    user: {
      findUnique: rec('user.findUnique', {
        id: 'u1',
        email: 'me@example.test',
        emailVerifiedAt: opts.emailVerified === false ? null : T,
        phone: '+919800000000',
        phoneVerifiedAt: T,
        fullName: 'Me Person',
        locale: 'en',
        countryOfResidence: 'IN',
        status: 'ACTIVE',
        createdAt: T,
      }),
    },
    booking: {
      findMany: rec('booking.findMany', [
        {
          userId: 'u1',
          reference: 'ETG-AAAA',
          status: 'PARTIALLY_REFUNDED',
          buyerName: 'Me Person',
          buyerEmail: 'me@example.test',
          paymentMethod: 'ONLINE',
          currency: 'INR',
          subtotalMinor: 100000,
          discountMinor: 0,
          customerFeeMinor: 2000,
          taxMinor: 18000,
          totalMinor: 120000,
          createdAt: T,
          confirmedAt: T,
          cancelledAt: null,
          event: { title: 'A Show' },
          eventSession: { startsAt: T, endsAt: T },
          tickets: [{ status: 'ACTIVE', seatLabel: 'A1', ticketType: { name: 'Gold' } }],
          refunds: [{ amountMinor: 50000, status: 'COMPLETED', createdAt: T }],
        },
      ]),
    },
    ticket: {
      findMany: rec('ticket.findMany', [
        {
          status: 'ACTIVE',
          seatLabel: null,
          ticketType: { name: 'General' },
          eventSession: { startsAt: T, event: { title: 'Gift Show' } },
        },
      ]),
    },
    notificationPreference: {
      findMany: rec('notificationPreference.findMany', [
        { type: 'EVENT_REMINDER', channel: 'EMAIL', enabled: true, updatedAt: T },
      ]),
    },
    organizerFollow: {
      findMany: rec('organizerFollow.findMany', [
        { createdAt: T, organization: { name: 'Org One' } },
      ]),
    },
    savedEvent: {
      findMany: rec('savedEvent.findMany', [
        { createdAt: T, event: { title: 'Saved Show', slug: 'saved-show' } },
      ]),
    },
    organizerNotificationPreference: {
      findMany: rec('organizerNotificationPreference.findMany', [
        {
          newEvents: true,
          earlyAccess: false,
          offers: false,
          cadence: 'INSTANT',
          updatedAt: T,
          organization: { name: 'Org One' },
        },
      ]),
    },
    review: {
      findMany: rec('review.findMany', [
        { rating: 5, comment: 'Great', createdAt: T, updatedAt: T, event: { title: 'A Show' } },
      ]),
    },
    feedback: {
      findMany: rec('feedback.findMany', [
        {
          reference: 'ETG-SUP-1',
          kind: 'CONTACT',
          subject: 'Hi',
          message: 'Help',
          rating: null,
          status: 'OPEN',
          createdAt: T,
        },
      ]),
    },
    userDevice: {
      findMany: rec('userDevice.findMany', [{ platform: 'android', createdAt: T }]),
    },
    communicationConsent: {
      findMany: rec('communicationConsent.findMany', [
        {
          organizationId: 'org1',
          purpose: 'ORGANIZER_UPDATES',
          channel: 'email',
          granted: true,
          source: 'checkout',
          policyVersion: 'v1',
          wordingText: 'Email me',
          createdAt: T,
        },
      ]),
    },
    marketingConsent: {
      findMany: rec('marketingConsent.findMany', [
        {
          channel: 'email',
          granted: false,
          source: 'signup',
          country: 'IN',
          policyVersion: 'v1',
          createdAt: T,
        },
      ]),
    },
    organization: {
      findMany: rec('organization.findMany', [{ id: 'org1', name: 'Org One' }]),
    },
  };
  return { prisma, calls };
}

describe('PersonalDataExportService', () => {
  it('returns exactly the pinned sections and fields', async () => {
    const { prisma } = makePrisma();
    const file = await new PersonalDataExportService(prisma as never).exportFor('u1', T);

    expect(Object.keys(file)).toEqual([
      'formatVersion',
      'generatedAt',
      'about',
      'profile',
      'communicationPreferences',
      'bookings',
      'ticketsAssignedToYou',
      'followedOrganizers',
      'savedEvents',
      'reviews',
      'supportAndFeedback',
      'devices',
      'consents',
    ]);
    expect(Object.keys(file.profile)).toEqual([
      'fullName',
      'email',
      'emailVerified',
      'phone',
      'phoneVerified',
      'locale',
      'countryOfResidence',
      'accountCreatedAt',
    ]);
    const booking = file.bookings.items[0];
    expect(Object.keys(booking)).toEqual([
      'reference',
      'madeAs',
      'status',
      'buyerName',
      'buyerEmail',
      'buyerPhone',
      'event',
      'startsAt',
      'endsAt',
      'paymentMethod',
      'currency',
      'amountsMinor',
      'bookedAt',
      'confirmedAt',
      'cancelledAt',
      'tickets',
      'refunds',
    ]);
    expect(Object.keys(booking.tickets[0])).toEqual(['ticketType', 'seat', 'status']);
    expect(Object.keys(booking.refunds[0])).toEqual(['amountMinor', 'status', 'requestedAt']);
    expect(file.devices.items).toEqual([{ platform: 'android', registeredAt: T.toISOString() }]);
    expect(Object.keys(file.consents.organizerEmail.items[0])).toEqual([
      'organizer',
      'purpose',
      'channel',
      'granted',
      'source',
      'policyVersion',
      'wording',
      'recordedAt',
    ]);
    expect(file.consents.organizerEmail.items[0].organizer).toBe('Org One');
    expect(Object.keys(file.supportAndFeedback.items[0])).toEqual([
      'reference',
      'kind',
      'subject',
      'message',
      'rating',
      'status',
      'createdAt',
    ]);
    expect(Object.keys(file.ticketsAssignedToYou.items[0])).toEqual([
      'event',
      'startsAt',
      'ticketType',
      'seat',
      'status',
    ]);
  });

  it('never selects or returns a forbidden column', async () => {
    const { prisma, calls } = makePrisma();
    const file = await new PersonalDataExportService(prisma as never).exportFor('u1', T);

    const selected = new Set<string>();
    for (const c of calls) if (c.args?.select) collectKeys(c.args.select, selected);
    const returned = collectKeys(file);
    for (const col of FORBIDDEN_COLUMNS) {
      expect({ col, selected: selected.has(col) }).toEqual({ col, selected: false });
      expect({ col, returned: returned.has(col) }).toEqual({ col, returned: false });
    }
    // Every read names its columns: nothing is fetched whole.
    for (const c of calls.filter((c) => /findMany|findUnique/.test(c.model))) {
      expect({ model: c.model, hasSelect: Boolean(c.args?.select) }).toEqual({
        model: c.model,
        hasSelect: true,
      });
    }
  });

  it('scopes every query to the caller', async () => {
    const { prisma, calls } = makePrisma();
    await new PersonalDataExportService(prisma as never).exportFor('u1', T);
    for (const c of calls) {
      if (c.model === 'auditLog.create' || c.model === 'organization.findMany') continue;
      expect(JSON.stringify(c.args.where)).toContain('"u1"');
    }
    for (const c of calls.filter((c) => c.model.endsWith('findMany') && c.args.take)) {
      expect(c.args.take).toBe(SECTION_LIMIT + 1);
    }
  });

  it('matches guest bookings only on a verified email', async () => {
    const verified = makePrisma();
    await new PersonalDataExportService(verified.prisma as never).exportFor('u1', T);
    const w1 = verified.calls.find((c) => c.model === 'booking.findMany')!.args.where;
    expect(w1.OR).toEqual([
      { userId: 'u1' },
      { userId: null, buyerEmail: { equals: 'me@example.test', mode: 'insensitive' } },
    ]);

    const unverified = makePrisma({ emailVerified: false });
    await new PersonalDataExportService(unverified.prisma as never).exportFor('u1', T);
    const w2 = unverified.calls.find((c) => c.model === 'booking.findMany')!.args.where;
    expect(w2.OR).toEqual([{ userId: 'u1' }]);
  });

  it('writes one audit row (who and when, never the content) before reading any record', async () => {
    const { prisma, calls } = makePrisma();
    await new PersonalDataExportService(prisma as never).exportFor('u1', T);
    const audits = calls.filter((c) => c.model === 'auditLog.create');
    expect(audits).toHaveLength(1);
    expect(audits[0].args.data).toEqual({
      actorUserId: 'u1',
      action: DATA_EXPORT_AUDIT_ACTION,
      entityType: 'User',
      entityId: 'u1',
      metadata: { formatVersion: 1 },
    });
    const auditAt = calls.indexOf(audits[0]);
    const firstRecordRead = calls.findIndex((c) => c.model === 'booking.findMany');
    expect(auditAt).toBeLessThan(firstRecordRead);
  });

  it(`refuses the export after ${EXPORTS_PER_HOUR} in the last hour, and audits nothing`, async () => {
    const { prisma, calls } = makePrisma({ recentExports: EXPORTS_PER_HOUR });
    await expect(
      new PersonalDataExportService(prisma as never).exportFor('u1', T),
    ).rejects.toMatchObject({ status: 429 });
    const count = calls.find((c) => c.model === 'auditLog.count')!.args.where;
    expect(count).toEqual({
      actorUserId: 'u1',
      action: DATA_EXPORT_AUDIT_ACTION,
      createdAt: { gte: new Date(T.getTime() - 60 * 60 * 1000) },
    });
    expect(calls.some((c) => c.model === 'auditLog.create')).toBe(false);
    expect(calls.some((c) => c.model === 'booking.findMany')).toBe(false);
  });

  it('marks a section truncated past the cap', async () => {
    const { prisma } = makePrisma();
    const many = Array.from({ length: SECTION_LIMIT + 1 }, () => ({
      platform: 'ios',
      createdAt: T,
    }));
    prisma.userDevice.findMany = async () => many as never;
    const file = await new PersonalDataExportService(prisma as never).exportFor('u1', T);
    expect(file.devices.items).toHaveLength(SECTION_LIMIT);
    expect(file.devices.truncated).toBe(true);
    expect(file.bookings.truncated).toBe(false);
  });
});
