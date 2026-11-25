import { describe, expect, it } from 'vitest';
import en from '@eticketsgo/i18n/messages/en/storefront.json';
import frCA from '@eticketsgo/i18n/messages/fr-CA/storefront.json';
import { closedByTimeout, MIN_SECONDS_TO_PAY, razorpayTimeoutOption } from './razorpay-timing';
import { confirmationPollMs } from './late-payment-notice';

/** 2026-11-25: Checkout stayed open past the hold, and the buyer was then told only "expired". */
describe('Razorpay checkout timing', () => {
  it('passes the server-computed timeout to Checkout', () => {
    expect(razorpayTimeoutOption(570)).toEqual({ timeout: 570 });
  });
  it('passes nothing when an older API sent no timeout', () => {
    expect(razorpayTimeoutOption(undefined)).toEqual({});
    expect(razorpayTimeoutOption(0)).toEqual({});
  });
  it('tells a timeout from the buyer closing Checkout', () => {
    expect(closedByTimeout(0, 60, 59_500)).toBe(true);
    expect(closedByTimeout(0, 60, 20_000)).toBe(false);
    expect(closedByTimeout(0, undefined, 999_999)).toBe(false);
  });
  it('asks for at least the server minimum plus its safety margin before opening', () => {
    expect(MIN_SECONDS_TO_PAY).toBeGreaterThanOrEqual(90);
  });
});

describe('the confirmation page keeps asking only while something can change', () => {
  const lp = (stage: string) =>
    ({ stage, amountMinor: 71298, currency: 'INR', refundId: null }) as never;
  const now = 1_000_000;

  it('polls fast while awaiting payment, and stops once confirmed', () => {
    expect(confirmationPollMs({ status: 'PENDING_PAYMENT', paidAt: null, now })).toBe(4000);
    expect(confirmationPollMs({ status: 'CONFIRMED', paidAt: now, now })).toBe(false);
  });
  it('keeps asking for five minutes after the app reported a payment on an ended booking', () => {
    expect(confirmationPollMs({ status: 'EXPIRED', paidAt: now - 60_000, now })).toBe(5000);
    expect(confirmationPollMs({ status: 'EXPIRED', paidAt: now - 6 * 60_000, now })).toBe(false);
    expect(confirmationPollMs({ status: 'EXPIRED', paidAt: null, now })).toBe(false);
  });
  it('follows a refund until it is complete', () => {
    expect(
      confirmationPollMs({
        status: 'EXPIRED',
        latePayment: lp('REFUND_INITIATED'),
        paidAt: null,
        now,
      }),
    ).toBe(30_000);
    expect(
      confirmationPollMs({
        status: 'EXPIRED',
        latePayment: lp('REFUND_COMPLETED'),
        paidAt: null,
        now,
      }),
    ).toBe(false);
  });
});

describe('every late-payment stage has copy in both languages', () => {
  const stages = [
    'RECEIVED',
    'CONFIRMED',
    'REFUND_INITIATED',
    'REFUND_COMPLETED',
    'REFUND_DELAYED',
  ];
  it.each([
    ['en', en],
    ['fr-CA', frCA],
  ])('%s', (_loc, m) => {
    const lpm = (m as unknown as { latePayment: Record<string, { title: string; body: string }> })
      .latePayment;
    for (const s of stages) {
      expect(lpm[s].title.length).toBeGreaterThan(0);
      expect(lpm[s].body).toContain('{amount}');
    }
    const checkout = (m as unknown as { checkout: Record<string, string> }).checkout;
    expect(checkout.checkoutTimedOut).toBeTruthy();
    expect(checkout.holdTooShort).toBeTruthy();
  });
  it('copy is plain ASCII (house rule)', () => {
    // eslint-disable-next-line no-control-regex
    expect(JSON.stringify((en as { latePayment: unknown }).latePayment)).toMatch(/^[\x00-\x7F]*$/);
  });
});
