import { NotificationType } from '@eticketsgo/shared-types';
import { LateCaptureService } from './late-capture.service';

/** The payload of the buyer's late-payment email: it carries the show's own time zone. */
describe('late payment notice payload', () => {
  it('sends the venue time zone next to the start time', async () => {
    const send = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      lateCapture: {
        findUnique: jest.fn().mockResolvedValue({ notifiedStages: [] }),
        update: jest.fn().mockResolvedValue({}),
      },
      booking: {
        findUnique: jest.fn().mockResolvedValue({
          userId: 'u-1',
          buyerEmail: 'b@example.test',
          event: { title: 'Kalki', venue: { timezone: 'Asia/Kolkata', country: 'IN' } },
          eventSession: {
            startsAt: new Date('2026-09-20T13:30:00Z'),
            screen: { venue: { timezone: 'Asia/Kolkata', country: 'IN' }, cinema: null },
          },
        }),
      },
    };
    const service = new LateCaptureService(
      prisma as never,
      {} as never,
      {} as never,
      {} as never,
      { send } as never,
      {} as never,
      {} as never,
    );
    const row = {
      id: 'lc-1',
      bookingId: 'bk-1',
      kind: 'UNPAYABLE_BOOKING',
      amountMinor: 50000,
      currency: 'INR',
    };
    await (
      service as never as { notifyCustomer: (r: unknown, s: string) => Promise<void> }
    ).notifyCustomer(row, 'RECEIVED');

    const args = send.mock.calls[0][0];
    expect(args.type).toBe(NotificationType.LATE_PAYMENT_UPDATE);
    expect(args.payload).toMatchObject({
      startsAt: '2026-09-20T13:30:00.000Z',
      timeZone: 'Asia/Kolkata',
    });
  });
});
