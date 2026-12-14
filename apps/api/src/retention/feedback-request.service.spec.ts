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
  } = {},
) {
  const config = { ...BASE_CONFIG, ...(opts.config ?? {}) };
  const tx = {
    eventFeedbackRequest: {
      createMany: jest.fn().mockResolvedValue({ count: opts.insertCount ?? 1 }),
    },
  };
  const prisma = {
    $queryRaw: jest.fn().mockResolvedValue(opts.candidates ?? [{ userId: 'u_1', eventId: 'ev_1' }]),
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
        movieId: opts.movieId ?? null,
        organization: { name: 'Treasure Valley Arts' },
      }),
    },
    review: { findFirst: jest.fn().mockResolvedValue(opts.review ?? null) },
    eventFeedbackRequest: {
      createMany: jest.fn().mockResolvedValue({ count: opts.insertCount ?? 1 }),
    },
    $transaction: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
  };
  const notifications = { send: jest.fn().mockResolvedValue(undefined) };
  const consent = {
    feedbackRequests: jest
      .fn()
      .mockResolvedValue({ granted: opts.feedbackAllowed ?? true, decidedAt: null }),
    globalMarketingUnsubscribed: jest.fn().mockResolvedValue(opts.unsubscribedFromAll ?? false),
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
      channels: ['email'],
      intentKey: 'feedback-request:u_1:ev_1',
    });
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

  it('keeps going when one person fails, and leaves them to the next tick', async () => {
    const { service, notifications } = setup({
      candidates: [
        { userId: 'u_1', eventId: 'ev_1' },
        { userId: 'u_2', eventId: 'ev_1' },
      ],
    });
    notifications.send.mockRejectedValueOnce(new Error('boom'));
    const summary = await service.runDue(NOW);
    expect(summary).toMatchObject({ considered: 2, sent: 1, failed: 1 });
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
    expect(sql).toContain('NOT EXISTS');
  });
});
