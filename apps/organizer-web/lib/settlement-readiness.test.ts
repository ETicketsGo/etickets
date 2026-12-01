import { describe, expect, it } from 'vitest';
import type { PayoutSummary } from '@eticketsgo/web-kit';
import { settlementReadiness } from './settlement-readiness';

const fmt = (iso: string) => iso.slice(0, 10);
const currency = (net: number) => ({
  currency: 'INR',
  gross: 0,
  discount: 0,
  bookingFee: 0,
  paymentFee: 0,
  organizerFee: 0,
  refund: 0,
  net,
  paid: 0,
  pending: 0,
  held: 553500,
});
const summary = (over: Partial<PayoutSummary> = {}): PayoutSummary => ({
  organizationId: 'o1',
  eventId: null,
  asOf: '2026-11-29T05:00:00Z',
  holdDays: 7,
  currencies: [currency(0)],
  heldRevenue: [
    {
      eventId: 'e2',
      eventTitle: 'Later show',
      currency: 'INR',
      grossMinor: 1000,
      payableFrom: '2026-12-20T09:30:00Z',
    },
    {
      eventId: 'e1',
      eventTitle: 'Stitch and Spills',
      currency: 'INR',
      grossMinor: 553500,
      payableFrom: '2026-12-06T09:30:00Z',
    },
  ],
  excluded: { providerSettledEvents: 0 },
  ...over,
});

describe('settlementReadiness', () => {
  it('turns Generate off while everything is held, naming the earliest event and date', () => {
    const r = settlementReadiness(summary(), fmt);
    expect(r.canGenerate).toBe(false);
    expect(r.reason).toBe(
      'Nothing is ready to settle yet. The earliest is Stitch and Spills, from 2026-12-06, once the event has ended and its 7-day holding period has passed.',
    );
    expect(r.upcoming.map((u) => u.eventTitle)).toEqual(['Stitch and Spills', 'Later show']);
    expect(r.earliestByCurrency).toEqual({ INR: '2026-12-06T09:30:00Z' });
  });

  it('keeps Generate on when anything is ready, or owed back', () => {
    expect(settlementReadiness(summary({ currencies: [currency(553500)] }), fmt).canGenerate).toBe(
      true,
    );
    expect(settlementReadiness(summary({ currencies: [currency(-500)] }), fmt).canGenerate).toBe(
      true,
    );
  });

  it('turns Generate off while the payment provider has not paid for all of it', () => {
    const waiting = {
      ...currency(553500),
      ready: 0,
      funds: {
        paymentCount: 15,
        settledCount: 6,
        requiredMinor: 564570,
        settledMinor: 244188,
        waitingMinor: 320382,
        unbackedBookingCount: 0,
        proven: false,
        expectedBy: '2099-12-02',
      },
    };
    const r = settlementReadiness(summary({ currencies: [waiting] }), fmt);
    expect(r.canGenerate).toBe(false);
    expect(r.reason).toBe(
      'Waiting for the payment provider: 6 of 15 payments have reached ETicketsGo, the rest expected by about 2099-12-02. You can generate the settlement once all of them have arrived.',
    );
    const settled = { ...waiting, ready: 553500, funds: { ...waiting.funds, proven: true } };
    expect(settlementReadiness(summary({ currencies: [settled] }), fmt).canGenerate).toBe(true);
  });

  it('says there is nothing to settle when nothing is held either', () => {
    const r = settlementReadiness(summary({ heldRevenue: [] }), fmt);
    expect(r.canGenerate).toBe(false);
    expect(r.reason).toBe('Nothing to settle: there are no unsettled ticket sales.');
  });

  it('leaves the decision to the API until the summary loads', () => {
    expect(settlementReadiness(undefined, fmt)).toEqual({
      canGenerate: true,
      reason: null,
      upcoming: [],
      earliestByCurrency: {},
    });
  });
});
