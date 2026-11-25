import {
  backoffMs,
  judgeRefunds,
  lateCaptureRefundKey,
  restoreDecision,
  RESTORE_CUTOFF_MS,
  type RestoreFacts,
} from './late-capture-policy';

/** Every rule that decides between giving the buyer their tickets and giving their money back. */
describe('late capture policy', () => {
  const now = new Date('2026-11-25T15:00:00Z');
  const booking: RestoreFacts = {
    bookingStatus: 'EXPIRED',
    seatBased: false,
    hasAddOns: false,
    feePolicyId: null,
    totalMinor: 71298,
    currency: 'INR',
    bookingOrderId: 'order_1',
    sessionStatus: 'SCHEDULED',
    sessionStartsAt: new Date('2026-11-29T10:00:00Z'),
    eventStatus: 'PUBLISHED',
    newerBookingsBySameBuyer: 0,
  };
  const capture = { amountMinor: 71298, currency: 'INR', orderId: 'order_1' };

  describe('restore only what can be guaranteed', () => {
    it('restores the 2026-11-25 shape: expired GA booking, same money, same order, show ahead', () => {
      expect(restoreDecision(booking, capture, now)).toEqual({ restorable: true });
    });

    const refused: Array<[string, Partial<RestoreFacts>, Partial<typeof capture>, RegExp]> = [
      [
        'a cancelled booking (the buyer let it go)',
        { bookingStatus: 'CANCELLED' },
        {},
        /cancelled/,
      ],
      [
        'a confirmed booking (this is a second charge)',
        { bookingStatus: 'CONFIRMED' },
        {},
        /confirmed/,
      ],
      ['reserved seats', { seatBased: true }, {}, /reserved seats/],
      ['add-ons', { hasAddOns: true }, {}, /add-ons/],
      ['a limited fee policy', { feePolicyId: 'fp1' }, {}, /fee policy/],
      ['a different amount', {}, { amountMinor: 71297 }, /amount paid/],
      ['a different currency', {}, { currency: 'USD' }, /currency/],
      ['another order', {}, { orderId: 'order_2' }, /own checkout order/],
      ['no order on the booking', { bookingOrderId: null }, {}, /own checkout order/],
      ['a cancelled show', { sessionStatus: 'CANCELLED' }, {}, /show is cancelled/],
      [
        'a show starting within the cutoff',
        { sessionStartsAt: new Date(now.getTime() + RESTORE_CUTOFF_MS - 1) },
        {},
        /starts within/,
      ],
      ['an unpublished event', { eventStatus: 'PAUSED' }, {}, /event is paused/],
      [
        'a buyer who already re-booked',
        { newerBookingsBySameBuyer: 1 },
        {},
        /booked this show again/,
      ],
    ];
    it.each(refused)('refunds instead for %s', (_name, b, c, reason) => {
      const d = restoreDecision({ ...booking, ...b }, { ...capture, ...c }, now);
      expect(d.restorable).toBe(false);
      expect((d as { reason: string }).reason).toMatch(reason);
    });
  });

  describe('what the provider already shows', () => {
    const r = (
      amountMinor: number,
      status: 'COMPLETED' | 'PROCESSING' | 'FAILED',
      key: string | null = null,
    ) => ({
      refundRef: `rfnd_${amountMinor}_${status}`,
      amountMinor,
      status,
      idempotencyKey: key,
    });

    it('nothing live: none (and a refused one of OURS is reported)', () => {
      expect(judgeRefunds([], 100, null)).toEqual({ kind: 'NONE', ownFailed: null });
      expect(judgeRefunds([r(100, 'FAILED', 'k1')], 100, 'k1')).toMatchObject({
        kind: 'NONE',
        ownFailed: { idempotencyKey: 'k1' },
      });
    });
    it('a dashboard refund of the full amount covers it: never sent again', () => {
      expect(judgeRefunds([r(100, 'COMPLETED')], 100, null)).toMatchObject({
        kind: 'COVERED',
        processed: true,
      });
    });
    it('pending is covered but not processed', () => {
      expect(judgeRefunds([r(100, 'PROCESSING', 'k1')], 100, 'k1')).toMatchObject({
        kind: 'COVERED',
        processed: false,
        refundRef: 'rfnd_100_PROCESSING',
      });
    });
    it('a partial refund made elsewhere is a mismatch for a person', () => {
      expect(judgeRefunds([r(40, 'COMPLETED')], 100, null).kind).toBe('MISMATCH');
    });
    it('more refunded than captured is a mismatch, loudly', () => {
      const p = judgeRefunds([r(100, 'COMPLETED'), r(100, 'PROCESSING')], 100, null);
      expect(p).toMatchObject({ kind: 'MISMATCH', refundedMinor: 200 });
    });
    it('a failed refund beside a processed one does not count twice', () => {
      expect(judgeRefunds([r(100, 'FAILED'), r(100, 'COMPLETED')], 100, null).kind).toBe('COVERED');
    });
  });

  it('refund keys fit Razorpay receipt (40 chars) and change only by generation', () => {
    const id = 'cmww8vpsb00hb12jg24hgrl0y';
    expect(lateCaptureRefundKey(id, 1)).toBe(`etg-lc-${id}`);
    expect(lateCaptureRefundKey(id, 2)).toBe(`etg-lc-${id}-2`);
    expect(lateCaptureRefundKey(id, 999).length).toBeLessThanOrEqual(40);
  });

  it('backs off 1, 2, 4 ... minutes, never more than 30', () => {
    expect([1, 2, 3, 4, 10].map((n) => backoffMs(n) / 60_000)).toEqual([1, 2, 4, 8, 30]);
  });
});
