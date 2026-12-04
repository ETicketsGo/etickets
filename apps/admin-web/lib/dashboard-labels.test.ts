import { describe, expect, it } from 'vitest';
import { failedPaymentsQueue } from './attention';
import {
  bookingsLabel,
  failedPaymentsAllTimeLabel,
  FAILED_PAYMENTS_WEEK_SCOPE,
  notCountedAsFailures,
} from './dashboard-labels';

describe('platform overview labels', () => {
  const week = failedPaymentsQueue(new Date('2026-10-12T10:00:00Z')).label(39);

  it('the weekly failed-payments line names its window and that it spans every market', () => {
    expect(week).toContain('last 7 days');
    expect(week).toContain(FAILED_PAYMENTS_WEEK_SCOPE);
  });

  it('the per-market failed-payments tile names its currency and that it is all time', () => {
    const tile = failedPaymentsAllTimeLabel('INR');
    expect(tile).toContain('INR');
    expect(tile).toContain('all time');
    expect(tile).not.toContain('7 days');
  });

  it('the two failure counts can never carry the same words', () => {
    expect(week).not.toBe(failedPaymentsAllTimeLabel('INR'));
  });

  it('names what the failure count leaves out, and says nothing when there is none', () => {
    expect(
      notCountedAsFailures({
        PAYMENT_FAILED: 4,
        CHECKOUT_ABANDONED: 1200,
        CHECKOUT_CANCELLED: 3,
        LATE_CAPTURE_REFUNDED: 1,
        AWAITING_RECONCILIATION: 0,
      }),
    ).toBe('Not counted: 1,200 abandoned, 3 cancelled by buyer, 1 paid late, refunded');
    expect(notCountedAsFailures({ PAYMENT_FAILED: 4 })).toBe('');
    expect(notCountedAsFailures(undefined)).toBe('');
  });

  it('a bookings count names its market', () => {
    expect(bookingsLabel('USD')).toBe('Bookings in USD');
    expect(bookingsLabel(undefined)).toContain('all markets');
  });
});
