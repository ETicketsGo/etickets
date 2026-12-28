import { EventFeedbackService } from './event-feedback.service';
import { PlatformFeedbackService } from './platform-feedback.service';
import { feedbackKey, signFeedbackToken } from './feedback-token';

const CONFIG: Record<string, string> = {
  APP_ENV: 'LOCAL',
  JWT_ACCESS_SECRET: 'jwt-secret-for-tests',
  ORGANIZER_FEEDBACK_VIEW_ENABLED: 'true',
  ORGANIZER_PLATFORM_FEEDBACK_ENABLED: 'true',
};
const config = (overrides: Record<string, string | undefined> = {}) => {
  const values = { ...CONFIG, ...overrides };
  return { get: (k: string) => values[k] } as never;
};
const USER = { id: 'org_user', email: 'o@example.test', fullName: 'O', roles: [] } as never;
const DAY = 86_400_000;

function tokenFor(claims: { requestId: string; userId: string | null; eventId: string }) {
  return signFeedbackToken(
    { ...claims, issuedAt: Math.floor(Date.now() / 1000) },
    feedbackKey(config()),
  );
}

function eventFeedback(
  opts: {
    answeredAt?: Date | null;
    flagOff?: boolean;
    /** A guest's request row: no account, keyed by the booking. */
    guest?: boolean;
    bookingStatus?: string;
  } = {},
) {
  const request = {
    id: 'req_1',
    userId: opts.guest ? null : 'u_1',
    bookingId: opts.guest ? 'bk_g1' : null,
    eventId: 'ev_1',
    sentAt: new Date(),
    answeredAt: opts.answeredAt ?? null,
    event: {
      id: 'ev_1',
      title: 'Boise Jazz Night',
      slug: 'boise-jazz-night',
      organization: { id: 'org_1', name: 'Treasure Valley Arts', slug: 'tva' },
    },
  };
  let answered = !!opts.answeredAt;
  const prisma = {
    eventFeedbackRequest: {
      findUnique: jest.fn(async () => ({ ...request, answeredAt: answered ? new Date() : null })),
      updateMany: jest.fn(async () => {
        if (answered) return { count: 0 };
        answered = true;
        return { count: 1 };
      }),
      update: jest.fn(async () => {
        answered = false;
        return request;
      }),
      count: jest.fn().mockResolvedValue(12),
      findMany: jest
        .fn()
        // Guests' ratings, then guests' comments (see forOrganizer).
        .mockResolvedValueOnce([{ guestRating: 3 }])
        .mockResolvedValueOnce([
          { guestRating: 3, guestComment: 'Good, a bit loud', answeredAt: new Date() },
        ]),
    },
    booking: {
      findUnique: jest.fn().mockResolvedValue({ status: opts.bookingStatus ?? 'CONFIRMED' }),
    },
    event: {
      findUnique: jest.fn().mockResolvedValue({ id: 'ev_1', organizationId: 'org_1' }),
    },
    review: {
      findMany: jest
        .fn()
        .mockResolvedValueOnce([{ rating: 5 }, { rating: 4 }, { rating: 2 }])
        .mockResolvedValueOnce([
          { rating: 5, comment: 'Loved the second set', createdAt: new Date() },
          { rating: 2, comment: '   ', createdAt: new Date() },
        ]),
    },
    $queryRaw: jest.fn().mockResolvedValue([{ eventId: 'ev_1', average: 3.7, count: 3 }]),
  };
  const reviews = { rateAs: jest.fn().mockResolvedValue({ id: 'r_1' }) };
  const access = { assertMember: jest.fn().mockResolvedValue(undefined) };
  const service = new EventFeedbackService(
    prisma as never,
    reviews as never,
    access as never,
    config(opts.flagOff ? { ORGANIZER_FEEDBACK_VIEW_ENABLED: undefined } : {}),
  );
  return { service, prisma, reviews, access };
}

describe('the rating link', () => {
  const token = tokenFor({ requestId: 'req_1', userId: 'u_1', eventId: 'ev_1' });

  it('shows what is being rated and changes nothing', async () => {
    const { service, prisma, reviews } = eventFeedback();
    const preview = await service.preview(token);
    expect(preview).toMatchObject({
      event: { title: 'Boise Jazz Night' },
      organization: { name: 'Treasure Valley Arts' },
      answered: false,
      // An account holder's answer becomes a public review under their name.
      publicReview: true,
    });
    expect(prisma.eventFeedbackRequest.updateMany).not.toHaveBeenCalled();
    expect(reviews.rateAs).not.toHaveBeenCalled();
  });

  it('records the rating as the person the link names, through the normal review rule', async () => {
    const { service, reviews } = eventFeedback();
    await service.submit(token, { rating: 4, comment: '  Great sound  ' });
    expect(reviews.rateAs).toHaveBeenCalledWith(
      'u_1',
      { eventId: 'ev_1', rating: 4, comment: 'Great sound' },
      // On the event that was asked about, never an older review on another listing.
      { onThisListing: true },
    );
  });

  it('works once: a second use is refused', async () => {
    const { service, reviews } = eventFeedback();
    await service.submit(token, { rating: 4 });
    await expect(service.submit(token, { rating: 1 })).rejects.toMatchObject({
      status: 409,
    });
    expect(reviews.rateAs).toHaveBeenCalledTimes(1);
  });

  it('gives the link back when the rating is refused (say the booking was refunded since)', async () => {
    const { service, reviews, prisma } = eventFeedback();
    reviews.rateAs.mockRejectedValueOnce(new Error('not eligible'));
    await expect(service.submit(token, { rating: 4 })).rejects.toThrow('not eligible');
    expect(prisma.eventFeedbackRequest.update).toHaveBeenCalledWith({
      where: { id: 'req_1' },
      data: { answeredAt: null },
    });
  });

  it('refuses a link whose claims do not match the request it names', async () => {
    const { service } = eventFeedback();
    const stolen = tokenFor({ requestId: 'req_1', userId: 'someone_else', eventId: 'ev_1' });
    await expect(service.preview(stolen)).rejects.toMatchObject({ status: 404 });
    await expect(service.preview('not-a-token')).rejects.toMatchObject({ status: 400 });
  });
});

describe('the rating link for a guest who opted in', () => {
  const guestToken = tokenFor({ requestId: 'req_1', userId: null, eventId: 'ev_1' });

  it('keeps the answer on the request row, unpublished, and never as a public review', async () => {
    const { service, prisma, reviews } = eventFeedback({ guest: true });
    const result = await service.submit(guestToken, { rating: 4, comment: '  Great sound  ' });
    expect(result).toMatchObject({ answered: true, rating: 4 });
    expect(reviews.rateAs).not.toHaveBeenCalled();
    expect(prisma.eventFeedbackRequest.updateMany).toHaveBeenCalledWith({
      where: { id: 'req_1', answeredAt: null },
      data: { answeredAt: expect.any(Date), guestRating: 4, guestComment: 'Great sound' },
    });
  });

  it('works once', async () => {
    const { service } = eventFeedback({ guest: true });
    await service.submit(guestToken, { rating: 4 });
    await expect(service.submit(guestToken, { rating: 1 })).rejects.toMatchObject({
      status: 409,
    });
  });

  it('refuses a booking that no longer holds tickets (cancelled or fully refunded)', async () => {
    const { service, prisma } = eventFeedback({ guest: true, bookingStatus: 'REFUNDED' });
    await expect(service.submit(guestToken, { rating: 4 })).rejects.toMatchObject({
      status: 403,
    });
    expect(prisma.eventFeedbackRequest.updateMany).not.toHaveBeenCalled();
  });

  it('does not open an account row with a guest token, or a guest row with an account token', async () => {
    const account = eventFeedback();
    await expect(account.service.preview(guestToken)).rejects.toMatchObject({ status: 404 });
    const guest = eventFeedback({ guest: true });
    const accountToken = tokenFor({ requestId: 'req_1', userId: 'u_1', eventId: 'ev_1' });
    await expect(guest.service.preview(accountToken)).rejects.toMatchObject({ status: 404 });
  });
});

describe('what organizers see', () => {
  it('checks the caller is an owner or manager of the event organization', async () => {
    const { service, access } = eventFeedback();
    await service.forOrganizer(USER, 'ev_1');
    expect(access.assertMember).toHaveBeenCalledWith(USER, 'org_1', [
      'ORGANIZER_OWNER',
      'ORGANIZER_MANAGER',
    ]);
  });

  it('never selects who wrote a comment, and returns no name or id', async () => {
    const { service, prisma } = eventFeedback();
    const result = await service.forOrganizer(USER, 'ev_1');
    for (const call of prisma.review.findMany.mock.calls) {
      const select = (call[0] as { select: Record<string, unknown> }).select;
      expect(Object.keys(select).sort()).toEqual(
        Object.keys(select)
          .filter((k) => ['rating', 'comment', 'createdAt'].includes(k))
          .sort(),
      );
    }
    for (const call of prisma.eventFeedbackRequest.findMany.mock.calls) {
      const select = (call[0] as { select: Record<string, unknown> }).select;
      expect(Object.keys(select).every((k) => k.startsWith('guest') || k === 'answeredAt')).toBe(
        true,
      );
    }
    // Three account reviews (5, 4, 2) and one guest answer (3).
    expect(result).toMatchObject({ enabled: true, count: 4, average: 3.5, requestsSent: 12 });
    const json = JSON.stringify(result);
    expect(json).not.toMatch(/userId|bookingId|fullName|email|author|"id"/);
    // Blank comments are left out; the guest's comment is in.
    expect((result as { comments: { comment: string }[] }).comments.map((c) => c.comment)).toEqual(
      expect.arrayContaining(['Loved the second set', 'Good, a bit loud']),
    );
    expect((result as { comments: unknown[] }).comments).toHaveLength(2);
  });

  it('says only "not enabled" while the switch is off, after the same access check', async () => {
    const { service, access, prisma } = eventFeedback({ flagOff: true });
    expect(await service.forOrganizer(USER, 'ev_1')).toEqual({ enabled: false });
    expect(access.assertMember).toHaveBeenCalled();
    expect(prisma.review.findMany).not.toHaveBeenCalled();
    expect(await service.summaryForOrganization(USER, 'org_1')).toEqual({
      enabled: false,
      events: [],
    });
  });

  it('gives the events list an average and a count per event, for this organization only', async () => {
    const { service, prisma } = eventFeedback();
    const result = await service.summaryForOrganization(USER, 'org_1');
    expect(result).toEqual({
      enabled: true,
      events: [{ eventId: 'ev_1', average: 3.7, count: 3 }],
    });
    const sql = (prisma.$queryRaw.mock.calls[0][0] as readonly string[]).join('?');
    expect(sql).toContain('e."organizationId" = ?');
  });
});

describe('organizer feedback about ETicketsGo', () => {
  function platform(
    opts: { lastAskedAt?: Date | null; completed?: number; flagOff?: boolean } = {},
  ) {
    const prisma: Record<string, unknown> & {
      organizerPlatformFeedback: { findFirst: jest.Mock; create: jest.Mock };
    } = {
      organizerPlatformFeedback: {
        findFirst: jest
          .fn()
          .mockResolvedValue(opts.lastAskedAt ? { createdAt: opts.lastAskedAt } : null),
        create: jest.fn().mockResolvedValue({}),
      },
      event: { count: jest.fn().mockResolvedValue(opts.completed ?? 1) },
      $executeRaw: jest.fn().mockResolvedValue(1),
      $transaction: jest.fn(async (fn: (tx: unknown) => unknown): Promise<unknown> => fn(prisma)),
    };
    const access = { assertMember: jest.fn().mockResolvedValue(undefined) };
    const service = new PlatformFeedbackService(
      prisma as never,
      access as never,
      config(opts.flagOff ? { ORGANIZER_PLATFORM_FEEDBACK_ENABLED: undefined } : {}),
    );
    return { service, prisma, access };
  }
  const now = new Date('2026-12-14T12:00:00Z');

  it('is never shown and never written while the switch is off', async () => {
    const { service, prisma } = platform({ flagOff: true });
    expect(await service.prompt(USER, 'org_1', now)).toEqual({ enabled: false, show: false });
    expect(await service.submit(USER, 'org_1', { score: 9 }, now)).toEqual({ recorded: false });
    expect(prisma.organizerPlatformFeedback.create).not.toHaveBeenCalled();
  });

  it('is shown after an event has finished, to a member of the organization', async () => {
    const { service, access } = platform();
    expect(await service.prompt(USER, 'org_1', now)).toEqual({ enabled: true, show: true });
    expect(access.assertMember).toHaveBeenCalledWith(USER, 'org_1');
  });

  it('is not shown before any event has finished', async () => {
    const { service } = platform({ completed: 0 });
    expect((await service.prompt(USER, 'org_1', now)).show).toBe(false);
  });

  it('is asked at most once in 90 days: a second answer inside the window is not stored', async () => {
    const { service, prisma } = platform({ lastAskedAt: new Date(now.getTime() - 10 * DAY) });
    expect((await service.prompt(USER, 'org_1', now)).show).toBe(false);
    expect(await service.submit(USER, 'org_1', { score: 3 }, now)).toEqual({ recorded: false });
    expect(prisma.organizerPlatformFeedback.create).not.toHaveBeenCalled();
  });

  it('stores an answer with its comment, and a dismissal with no score', async () => {
    const { service, prisma } = platform();
    await service.submit(USER, 'org_1', { score: 9, comment: ' Payouts were quick ' }, now);
    expect(prisma.organizerPlatformFeedback.create).toHaveBeenLastCalledWith({
      data: {
        userId: 'org_user',
        organizationId: 'org_1',
        score: 9,
        comment: 'Payouts were quick',
        dismissed: false,
      },
    });
    await service.submit(USER, 'org_1', { dismissed: true, comment: 'ignored' }, now);
    expect(prisma.organizerPlatformFeedback.create).toHaveBeenLastCalledWith({
      data: {
        userId: 'org_user',
        organizationId: 'org_1',
        score: null,
        comment: null,
        dismissed: true,
      },
    });
  });
});
