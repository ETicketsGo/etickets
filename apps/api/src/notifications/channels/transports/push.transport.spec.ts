import { ConfigService } from '@nestjs/config';
import { NotificationType } from '@eticketsgo/shared-types';
import { RenderedNotification } from '../notification-channel.interface';
import {
  ExpoPushTransport,
  FcmPushTransport,
  PushLogTransport,
  selectPushTransport,
} from './push.transport';

const mockSend = jest.fn().mockResolvedValue('projects/x/messages/1');
const mockSendEachForMulticast = jest
  .fn()
  .mockResolvedValue({ successCount: 1, failureCount: 0, responses: [{ success: true }] });

jest.mock('firebase-admin/app', () => ({
  getApps: jest.fn().mockReturnValue([]),
  initializeApp: jest.fn().mockReturnValue({ name: 'eticketsgo-notifications' }),
  cert: jest.fn().mockReturnValue({ __cred: true }),
}));
jest.mock('firebase-admin/messaging', () => ({
  // Lazy factory so the mock consts are read at call-time, after they init.
  getMessaging: jest.fn(() => ({
    send: mockSend,
    sendEachForMulticast: mockSendEachForMulticast,
  })),
}));

function configFor(values: Record<string, string | undefined>): ConfigService {
  return { get: (k: string) => values[k] } as unknown as ConfigService;
}

function msg(over: Partial<RenderedNotification> = {}): RenderedNotification {
  return {
    type: NotificationType.EVENT_REMINDER,
    channel: 'push',
    locale: 'en',
    toEmail: null,
    userId: 'u1',
    subject: 'Reminder',
    body: 'Your event is coming up.',
    payload: { pushToken: 'tok-abc' },
    ...over,
  };
}

const fcmConfig = configFor({
  FCM_PROJECT_ID: 'proj',
  FCM_CLIENT_EMAIL: 'sa@proj.iam.gserviceaccount.com',
  FCM_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----\\n',
});

beforeEach(() => jest.clearAllMocks());

describe('PushLogTransport (default)', () => {
  it('logs and never calls FCM', async () => {
    await new PushLogTransport().send(msg());
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockSendEachForMulticast).not.toHaveBeenCalled();
  });
});

describe('FcmPushTransport', () => {
  it('sends the fixed lock-screen text and ids only, never the email body', async () => {
    await new FcmPushTransport(fcmConfig).send(
      msg({ payload: { pushToken: 'tok-abc', bookingId: 'bk-1', guestLink: 'https://x/secret' } }),
    );
    expect(mockSend).toHaveBeenCalledWith({
      token: 'tok-abc',
      notification: { title: 'Reminder', body: 'Your tickets are ready in the app.' },
      data: { type: 'EVENT_REMINDER', bookingId: 'bk-1', path: 'booking/bk-1' },
    });
  });

  it('multicasts when payload.pushTokens holds several tokens', async () => {
    await new FcmPushTransport(fcmConfig).send(msg({ payload: { pushTokens: ['t1', 't2'] } }));
    expect(mockSendEachForMulticast).toHaveBeenCalledWith({
      tokens: ['t1', 't2'],
      notification: { title: 'Reminder', body: 'Your tickets are ready in the app.' },
      data: { type: 'EVENT_REMINDER' },
    });
  });

  it('skips cleanly (no send, no throw) when no token is present', async () => {
    await expect(
      new FcmPushTransport(fcmConfig).send(msg({ payload: { bookingId: 'bk-1' } })),
    ).resolves.toMatchObject({ skipped: true, reason: 'no_device' });
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockSendEachForMulticast).not.toHaveBeenCalled();
  });

  it('propagates a provider error so retry/FAILED handling runs', async () => {
    mockSend.mockRejectedValueOnce(new Error('fcm unavailable'));
    await expect(new FcmPushTransport(fcmConfig).send(msg())).rejects.toThrow('fcm unavailable');
  });

  it('throws when a multicast has failures', async () => {
    mockSendEachForMulticast.mockResolvedValueOnce({
      successCount: 1,
      failureCount: 1,
      responses: [{ success: true }, { success: false, error: { message: 'invalid token' } }],
    });
    await expect(
      new FcmPushTransport(fcmConfig).send(msg({ payload: { pushTokens: ['t1', 't2'] } })),
    ).rejects.toThrow(/invalid token/);
  });

  it('fails fast when FCM_PROJECT_ID is missing', () => {
    expect(() => new FcmPushTransport(configFor({ FCM_CLIENT_EMAIL: 'a@b' }))).toThrow(
      /FCM_PROJECT_ID/,
    );
  });
});

describe('ExpoPushTransport: a request that never answers', () => {
  it('aborts after ten seconds instead of stalling the single-concurrency worker', async () => {
    const realFetch = global.fetch;
    const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
    const requested: number[] = [];
    // Records the bound the transport asked for, and fires quickly so the test does not wait.
    const spy = jest.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      requested.push(ms);
      return originalTimeout(20);
    });
    // A server that accepts the request and never replies: only an abort signal can end it.
    global.fetch = jest.fn(
      (_url: unknown, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    ) as unknown as typeof fetch;
    try {
      const transport = new ExpoPushTransport(configFor({}));
      await expect(
        transport.send(msg({ payload: { pushToken: 'ExponentPushToken[abc]' } })),
      ).rejects.toThrow('aborted');
      expect(requested).toEqual([10_000]);
    } finally {
      global.fetch = realFetch;
      spy.mockRestore();
    }
  });
});

describe('ExpoPushTransport: content and pruning', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });
  const tokA = 'ExponentPushToken[aaa]';
  const tokB = 'ExponentPushToken[bbb]';

  function fetchReturning(data: unknown[]) {
    const fn = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ data }) });
    global.fetch = fn as unknown as typeof fetch;
    return fn;
  }

  it('sends ids and a fixed sentence, never the email body or the payload credentials', async () => {
    const fetchMock = fetchReturning([{ status: 'ok', id: 't1' }]);
    const transport = new ExpoPushTransport(configFor({}));
    await transport.send(
      msg({
        type: NotificationType.BOOKING_CONFIRMED,
        subject: 'Your tickets for Jazz Night',
        body: 'Booking ETG-12345 seats A1, A2. Open https://x.test/guest/SECRET',
        payload: {
          pushTokens: [tokA],
          bookingId: 'cmbooking12345',
          reference: 'ETG-12345',
          seats: 'A1, A2',
          link: 'https://x.test/guest/SECRET',
          qrToken: 'QRSECRET',
        },
      }),
    );
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body as string)[0];
    expect(sent.title).toBe('Your tickets for Jazz Night');
    expect(sent.data).toEqual({
      type: 'BOOKING_CONFIRMED',
      bookingId: 'cmbooking12345',
      path: 'booking/cmbooking12345',
    });
    const wire = JSON.stringify(sent);
    for (const secret of ['ETG-12345', 'A1', 'SECRET', 'QRSECRET', 'pushTokens']) {
      expect(wire).not.toContain(secret);
    }
  });

  it('disables a token Expo reports as DeviceNotRegistered and does not throw', async () => {
    fetchReturning([
      { status: 'ok', id: 't1' },
      { status: 'error', message: 'gone', details: { error: 'DeviceNotRegistered' } },
    ]);
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const prisma = { userDevice: { updateMany } };
    const transport = new ExpoPushTransport(configFor({}), prisma as never);
    const out = await transport.send(msg({ payload: { pushTokens: [tokA, tokB] } }));
    expect(out.providerMessageId).toBe('t1');
    expect(updateMany).toHaveBeenCalledWith({
      where: { token: { in: [tokB] } },
      data: { disabled: true },
    });
  });

  it('still succeeds when disabling the dead token fails', async () => {
    fetchReturning([
      { status: 'error', message: 'gone', details: { error: 'DeviceNotRegistered' } },
    ]);
    const prisma = { userDevice: { updateMany: jest.fn().mockRejectedValue(new Error('db')) } };
    const transport = new ExpoPushTransport(configFor({}), prisma as never);
    await expect(transport.send(msg({ payload: { pushTokens: [tokA] } }))).resolves.toMatchObject({
      provider: 'expo',
    });
  });
});

describe('selectPushTransport', () => {
  it('defaults to the log transport when PUSH_PROVIDER is unset', () => {
    expect(selectPushTransport(configFor({}))).toBeInstanceOf(PushLogTransport);
  });

  it('selects FCM when PUSH_PROVIDER=fcm', () => {
    const t = selectPushTransport(
      configFor({
        PUSH_PROVIDER: 'fcm',
        FCM_PROJECT_ID: 'p',
        FCM_CLIENT_EMAIL: 'a@b',
        FCM_PRIVATE_KEY: 'k',
      }),
    );
    expect(t).toBeInstanceOf(FcmPushTransport);
  });

  it('fails fast when FCM is selected without keys', () => {
    expect(() => selectPushTransport(configFor({ PUSH_PROVIDER: 'fcm' }))).toThrow(
      /FCM_PROJECT_ID/,
    );
  });
});
