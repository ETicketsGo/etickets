import { FeedbackRequestService } from './feedback-request.service';
import { feedbackKey, verifyFeedbackToken } from './feedback-token';
import { unsubscribeKey, verifyUnsubscribeToken } from '../engagement/unsubscribe-token';

const NOW = new Date('2026-12-14T12:00:00Z');
const BASE_CONFIG: Record<string, string> = {
  FEEDBACK_REQUESTS_ENABLED: 'true',
  APP_ENV: 'LOCAL',
  JWT_ACCESS_SECRET: 'jwt-secret-for-tests',
  CUSTOMER_WEB_URL: 'https://shop.example.test',
};

function setup(
  opts: {
    config?: Record<string, string | undefined>;
    candidates?: { userId: string; eventId: string }[];
    user?: { id: string; email: string | null; locale: string | null } | null;
    movieId?: string | null;
    feedbackAllowed?: boolean;
    unsubscribedFromAll?: boolean;
    review?: { id: string } | null;
    insertCount?: number;
    openRow?: { id: string } | null;
    claimCount?: number;
    suppressed?: boolean;
    /** Guest candidates (bookings) returned by the second query. */
    guests?: { bookingId: string; eventId: string }[];
    guestBooking?: { id: string; buyerEmail: string } | null;
    guestDecision?: { allowed: true } | { allowed: false; reason: 'OPTED_OUT' | 'NOT_OPTED_IN' };
    guestLocale?: string | null;
  } = {},
) {
  const config = { ...BASE_CONFIG, ...(opts.config ?? {}) };
  const tx = {
    eventFeedbackRequest: {
      findUnique: jest.fn().mockResolvedValue(opts.openRow ?? null),
      updateMany: jest.fn().mockResolvedValue({ count: opts.claimCount ?? 1 }),
      createMany: jest.fn().mockResolvedValue({ count: opts.insertCount ?? 1 }),
    },
  };
  const queryRaw = jest.fn();
  if (opts.guests) {
    // Accounts first, then guests: the two queries run in that order.
    queryRaw.mockResolvedValueOnce(opts.candidates ?? []).mockResolvedValueOnce(opts.guests);
  } else {
    queryRaw.mockResolvedValue(opts.candidates ?? [{ userId: 'u_1', eventId: 'ev_1' }]);
  }
  const prisma = {
    $queryRaw: queryRaw,
    booking: {
      findFirst: jest.fn().mockResolvedValue(
        opts.guestBooking === null
          ? null
          : {
              id: opts.guestBooking?.id ?? 'bk_g1',
              buyerEmail: opts.guestBooking?.buyerEmail ?? 'Guest.Buyer@Example.test',
              event: {
                id: 'ev_1',
                title: 'Boise Jazz Night',
                organization: { name: 'Treasure Valley Arts' },
              },
            },
      ),
    },
    user: {
      findUnique: jest
        .fn()
        .mockResolvedValue(
          opts.user === undefined
            ? { id: 'u_1', email: 'asha@example.test', locale: null }
            : opts.user,
        ),
    },
    event: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'ev_1',
        title: 'Boise Jazz Night',
        slug: 'boise-jazz-night',
        movieId: opts.movieId ?? null,
        organization: { name: 'Treasure Valley Arts' },
      }),
    },
    review: { findFirst: jest.fn().mockResolvedValue(opts.review ?? null) },
    eventFeedbackRequest: {
      createMany: jest.fn().mockResolvedValue({ count: opts.insertCount ?? 1 }),
      // No row left open by an earlier failure, unless a test says so.
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      upsert: jest.fn().mockResolvedValue({}),
    },
    $transaction: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
  };
  const notifications = { send: jest.fn().mockResolvedValue(undefined) };
  const consent = {
    feedbackRequests: jest
      .fn()
      .mockResolvedValue({ granted: opts.feedbackAllowed ?? true, decidedAt: null }),
    guestFeedbackForEvent: jest
      .fn()
      .mockResolvedValue(opts.guestDecision ?? { allowed: false, reason: 'NOT_OPTED_IN' }),
    globalMarketingUnsubscribed: jest.fn().mockResolvedValue(opts.unsubscribedFromAll ?? false),
    optionalEmailSuppressed: jest.fn().mockResolvedValue(opts.suppressed ?? false),
    guestChoiceLocale: jest.fn().mockResolvedValue(opts.guestLocale ?? null),
  };
  const service = new FeedbackRequestService(
    prisma as never,
    notifications as never,
    consent as never,
    { get: (k: string) => config[k] } as never,
  );
  return { service, prisma, tx, notifications, consent, config };
}

describe('the "How was it?" sweep', () => {
  it('does nothing at all while FEEDBACK_REQUESTS_ENABLED is off', async () => {
    const { service, prisma, notifications } = setup({
      config: { FEEDBACK_REQUESTS_ENABLED: undefined },
    });
    const summary = await service.runDue(NOW);
    expect(summary).toEqual({ considered: 0, sent: 0, skipped: 0, failed: 0 });
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(notifications.send).not.toHaveBeenCalled();
  });

  it('records the request and queues one email-only message in the same transaction', async () => {
    const { service, tx, notifications } = setup();
    const summary = await service.runDue(NOW);
    expect(summary.sent).toBe(1);
    expect(tx.eventFeedbackRequest.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ userId: 'u_1', eventId: 'ev_1', sentAt: NOW })],
      skipDuplicates: true,
    });
    expect(notifications.send).toHaveBeenCalledTimes(1);
    const [input, passedTx] = notifications.send.mock.calls[0];
    expect(passedTx).toBe(tx);
    expect(input).toMatchObject({
      type: 'FEEDBACK_REQUEST',
      userId: 'u_1',
      toEmail: 'asha@example.test',
      // Push rides along for an account: the same opt-out gate and the same intent key as the
      // email, so a buyer who said no (or already reviewed) is skipped above, and a retry is
      // one ask. The transport skips cleanly when they have no device.
      channels: ['email', 'push'],
      intentKey: 'feedback-request:u_1:ev_1',
    });
    // The tap target travels as a slug, and the signed rating links stay in the email.
    expect(input.payload.eventSlug).toBe('boise-jazz-night');
  });

  it('sends nothing when the row already exists (another worker, a retry): once only', async () => {
    const { service, notifications } = setup({ insertCount: 0 });
    const summary = await service.runDue(NOW);
    expect(summary.sent).toBe(0);
    expect(notifications.send).not.toHaveBeenCalled();
  });

  it('builds five signed rating links and a feedback-only unsubscribe link on the storefront', async () => {
    const { service, notifications, config, tx } = setup();
    await service.runDue(NOW);
    const payload = notifications.send.mock.calls[0][0].payload;
    const requestId = tx.eventFeedbackRequest.createMany.mock.calls[0][0].data[0].id;
    expect(payload.ratingUrls).toHaveLength(5);
    payload.ratingUrls.forEach((url: string, i: number) => {
      const parsed = new URL(url);
      expect(parsed.origin).toBe('https://shop.example.test');
      expect(parsed.searchParams.get('rating')).toBe(String(i + 1));
      const token = parsed.pathname.split('/').pop();
      const claims = verifyFeedbackToken(
        token,
        feedbackKey({ get: (k: string) => config[k] }),
        NOW,
      );
      expect(claims).toMatchObject({ requestId, userId: 'u_1', eventId: 'ev_1' });
    });
    const unsubscribeToken = new URL(payload.unsubscribeUrl).pathname.split('/').pop();
    expect(
      verifyUnsubscribeToken(unsubscribeToken, unsubscribeKey({ get: (k: string) => config[k] })),
    ).toMatchObject({ scope: 'global', purpose: 'FEEDBACK_REQUESTS', userId: 'u_1' });
  });

  it('links a French-speaking customer to the French pages', async () => {
    const { service, notifications } = setup({
      user: { id: 'u_1', email: 'asha@example.test', locale: 'fr-CA' },
    });
    await service.runDue(NOW);
    const payload = notifications.send.mock.calls[0][0].payload;
    expect(new URL(payload.ratingUrls[0]).pathname.startsWith('/fr-CA/feedback/')).toBe(true);
    expect(new URL(payload.unsubscribeUrl).pathname.startsWith('/fr-CA/unsubscribe/')).toBe(true);
  });

  it.each([
    ['said no to feedback emails', { feedbackAllowed: false }, 'OPTED_OUT'],
    ['unsubscribed from all ETicketsGo email', { unsubscribedFromAll: true }, 'UNSUBSCRIBED'],
    ['has a bounce or complaint on the address', { suppressed: true }, 'SUPPRESSED'],
    ['already rated the event', { review: { id: 'r_1' } }, 'ALREADY_REVIEWED'],
  ])('skips a person who %s, and remembers it', async (_label, opts, reason) => {
    const { service, prisma, notifications } = setup(opts);
    const summary = await service.runDue(NOW);
    expect(summary).toMatchObject({ sent: 0, skipped: 1 });
    expect(notifications.send).not.toHaveBeenCalled();
    expect(prisma.eventFeedbackRequest.createMany).toHaveBeenCalledWith({
      data: [{ userId: 'u_1', eventId: 'ev_1', skippedReason: reason }],
      skipDuplicates: true,
    });
  });

  it('treats a rating of the same film through another cinema as already rated', async () => {
    const { service, prisma } = setup({ movieId: 'mv_1', review: { id: 'r_other_cinema' } });
    await service.runDue(NOW);
    expect(prisma.review.findFirst).toHaveBeenCalledWith({
      where: { userId: 'u_1', event: { movieId: 'mv_1' } },
      select: { id: true },
    });
  });

  it('keeps going when one person fails, and records the failed attempt', async () => {
    const { service, notifications, prisma } = setup({
      candidates: [
        { userId: 'u_1', eventId: 'ev_1' },
        { userId: 'u_2', eventId: 'ev_1' },
      ],
    });
    notifications.send.mockRejectedValueOnce(new TypeError('boom asha@example.test'));
    const summary = await service.runDue(NOW);
    expect(summary).toMatchObject({ considered: 2, sent: 1, failed: 1 });
    // One more attempt, with the error's class only (never its message, which may hold an address).
    expect(prisma.eventFeedbackRequest.upsert).toHaveBeenCalledWith({
      where: { userId_eventId: { userId: 'u_1', eventId: 'ev_1' } },
      create: { userId: 'u_1', eventId: 'ev_1', attempts: 1, lastError: 'TypeError' },
      update: { attempts: { increment: 1 }, lastError: 'TypeError' },
    });
    // ... and the row is closed once the attempts reach the cap.
    expect(prisma.eventFeedbackRequest.updateMany).toHaveBeenCalledWith({
      where: {
        userId: 'u_1',
        eventId: 'ev_1',
        sentAt: null,
        skippedReason: null,
        attempts: { gte: 3 },
      },
      data: { skippedReason: 'SEND_FAILED' },
    });
  });

  it('claims a row left open by an earlier failure instead of inserting a second one', async () => {
    const { service, tx, notifications } = setup({ openRow: { id: 'req_open' } });
    const summary = await service.runDue(NOW);
    expect(summary.sent).toBe(1);
    expect(tx.eventFeedbackRequest.updateMany).toHaveBeenCalledWith({
      where: { id: 'req_open', sentAt: null, skippedReason: null },
      data: { sentAt: NOW },
    });
    expect(tx.eventFeedbackRequest.createMany).not.toHaveBeenCalled();
    // The link is signed for the existing row, so it resolves.
    const url = new URL(notifications.send.mock.calls[0][0].payload.ratingUrls[0]);
    const claims = verifyFeedbackToken(
      url.pathname.split('/').pop(),
      feedbackKey({ get: (k: string) => BASE_CONFIG[k] }),
      NOW,
    );
    expect(claims).toMatchObject({ requestId: 'req_open' });
  });

  it('sends nothing when another worker claimed the open row first', async () => {
    const { service, notifications } = setup({ openRow: { id: 'req_open' }, claimCount: 0 });
    const summary = await service.runDue(NOW);
    expect(summary.sent).toBe(0);
    expect(notifications.send).not.toHaveBeenCalled();
  });

  it('puts the one-click unsubscribe URL (the API endpoint) in the payload for the headers', async () => {
    const { service, notifications } = setup({
      config: { PUBLIC_API_URL: 'https://api.example.test' },
    });
    await service.runDue(NOW);
    const payload = notifications.send.mock.calls[0][0].payload;
    const url = new URL(payload.oneClickUnsubscribeUrl);
    expect(url.origin).toBe('https://api.example.test');
    expect(url.pathname).toMatch(/^\/api\/public\/unsubscribe\/[^/]+$/);
    const token = url.pathname.split('/').pop();
    expect(
      verifyUnsubscribeToken(token, unsubscribeKey({ get: (k: string) => BASE_CONFIG[k] })),
    ).toMatchObject({ scope: 'global', purpose: 'FEEDBACK_REQUESTS', userId: 'u_1' });
  });

  it('asks the database only for finished, real events and live bookings', async () => {
    const { service, prisma } = setup({ candidates: [] });
    await service.runDue(NOW);
    const sql = (prisma.$queryRaw.mock.calls[0][0] as readonly string[]).join('?');
    expect(sql).toContain(`e."status" = 'COMPLETED'`);
    expect(sql).toContain(`e."testMarkedAt" IS NULL`);
    expect(sql).toContain(`s."status" <> 'CANCELLED'`);
    expect(sql).toContain(`b."status" IN ('CONFIRMED', 'PARTIALLY_REFUNDED')`);
    expect(sql).toContain(`u."status" = 'ACTIVE'`);
    // Open rows (failed, under the cap) come back; sent or skipped rows never do.
    expect(sql).toContain(`r."sentAt" IS NULL AND r."skippedReason" IS NULL`);
    // Failed people sort after fresh ones.
    expect(sql).toContain(`ORDER BY COALESCE(r."attempts", 0) ASC`);
  });
});

describe('the "How was it?" sweep for guests who opted in at checkout', () => {
  const GUEST = { bookingId: 'bk_g1', eventId: 'ev_1' };
  const OPTED_IN = { guestDecision: { allowed: true as const } };

  it('asks a guest who ticked the box: one email-only message to the booking address', async () => {
    const { service, tx, notifications, consent } = setup({
      guests: [GUEST],
      ...OPTED_IN,
      guestLocale: 'fr-CA',
    });
    const summary = await service.runDue(NOW);
    expect(summary).toMatchObject({ considered: 1, sent: 1 });
    // The guest rule is asked for THIS event: a tick on another event does not count.
    expect(consent.guestFeedbackForEvent).toHaveBeenCalledWith('guest.buyer@example.test', 'ev_1');
    expect(consent.feedbackRequests).not.toHaveBeenCalled();
    expect(tx.eventFeedbackRequest.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          userId: null,
          bookingId: 'bk_g1',
          eventId: 'ev_1',
          sentAt: NOW,
        }),
      ],
      skipDuplicates: true,
    });
    const [input] = notifications.send.mock.calls[0];
    expect(input).toMatchObject({
      type: 'FEEDBACK_REQUEST',
      userId: null,
      toEmail: 'guest.buyer@example.test',
      channels: ['email'],
      locale: 'fr-CA',
      bookingId: 'bk_g1',
      intentKey: 'feedback-request:guest:bk_g1',
    });
    // The rating link names no person, and the unsubscribe link stops only these emails.
    const url = new URL(input.payload.ratingUrls[0]);
    expect(url.pathname.startsWith('/fr-CA/feedback/')).toBe(true);
    const claims = verifyFeedbackToken(
      url.pathname.split('/').pop(),
      feedbackKey({ get: (k: string) => BASE_CONFIG[k] }),
      NOW,
    );
    expect(claims).toMatchObject({ userId: null, eventId: 'ev_1' });
    const unsub = verifyUnsubscribeToken(
      new URL(input.payload.unsubscribeUrl).pathname.split('/').pop(),
      unsubscribeKey({ get: (k: string) => BASE_CONFIG[k] }),
    );
    expect(unsub).toMatchObject({
      scope: 'global',
      purpose: 'FEEDBACK_REQUESTS',
      userId: null,
      email: 'guest.buyer@example.test',
    });
  });

  it('sends nothing to a guest who never ticked the box, and closes the booking as NOT_OPTED_IN', async () => {
    const { service, prisma, notifications } = setup({
      guests: [GUEST],
      guestDecision: { allowed: false, reason: 'NOT_OPTED_IN' },
    });
    const summary = await service.runDue(NOW);
    expect(summary).toMatchObject({ sent: 0, skipped: 1 });
    expect(notifications.send).not.toHaveBeenCalled();
    expect(prisma.eventFeedbackRequest.createMany).toHaveBeenCalledWith({
      data: [{ bookingId: 'bk_g1', eventId: 'ev_1', skippedReason: 'NOT_OPTED_IN' }],
      skipDuplicates: true,
    });
  });

  it.each([
    [
      'has a stop on the address (unsubscribe link or account setting)',
      { guestDecision: { allowed: false as const, reason: 'OPTED_OUT' as const } },
      'OPTED_OUT',
    ],
    ['unsubscribed from all ETicketsGo email', { unsubscribedFromAll: true }, 'UNSUBSCRIBED'],
    ['has a bounce or complaint on the address', { suppressed: true }, 'SUPPRESSED'],
  ])('sends nothing to an opted-in guest who %s', async (_label, extra, reason) => {
    const { service, prisma, notifications } = setup({ guests: [GUEST], ...OPTED_IN, ...extra });
    const summary = await service.runDue(NOW);
    expect(summary).toMatchObject({ sent: 0, skipped: 1 });
    expect(notifications.send).not.toHaveBeenCalled();
    expect(prisma.eventFeedbackRequest.createMany).toHaveBeenCalledWith({
      data: [{ bookingId: 'bk_g1', eventId: 'ev_1', skippedReason: reason }],
      skipDuplicates: true,
    });
  });

  it('does nothing for guests either while FEEDBACK_REQUESTS_ENABLED is off', async () => {
    const { service, prisma, notifications } = setup({
      guests: [GUEST],
      ...OPTED_IN,
      config: { FEEDBACK_REQUESTS_ENABLED: undefined },
    });
    await service.runDue(NOW);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(notifications.send).not.toHaveBeenCalled();
  });

  it('records a failed guest send against the booking, not an account', async () => {
    const { service, prisma, notifications } = setup({ guests: [GUEST], ...OPTED_IN });
    notifications.send.mockRejectedValueOnce(new TypeError('boom'));
    const summary = await service.runDue(NOW);
    expect(summary.failed).toBe(1);
    expect(prisma.eventFeedbackRequest.upsert).toHaveBeenCalledWith({
      where: { bookingId: 'bk_g1' },
      create: { bookingId: 'bk_g1', eventId: 'ev_1', attempts: 1, lastError: 'TypeError' },
      update: { attempts: { increment: 1 }, lastError: 'TypeError' },
    });
  });

  it('asks for guests only on live bookings, one per address and event, never one an account holds', async () => {
    const { service, prisma } = setup({ guests: [], candidates: [] });
    await service.runDue(NOW);
    const sql = (prisma.$queryRaw.mock.calls[1][0] as readonly string[]).join('?');
    expect(sql).toContain(`b."userId" IS NULL`);
    expect(sql).toContain(`DISTINCT ON (lower(btrim(b."buyerEmail")), b."eventId")`);
    expect(sql).toContain(`e."testMarkedAt" IS NULL`);
    expect(sql).toContain(`u3."status" = 'ACTIVE'`);
    expect(sql).toContain(`r."sentAt" IS NULL AND r."skippedReason" IS NULL`);
  });
});
