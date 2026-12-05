import React from 'react';
import { render, screen } from '@testing-library/react-native';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { BookingManage } from '../booking-manage';
import { amountLabel, type BookingDetail } from '../schema';

/**
 * Words about money must match what happened to the money (QA, 2026-12-05):
 *  - a released hold that was never paid said "Paid Rs 1,440.24";
 *  - an unpaid hold promised "You have not been charged", which the app cannot know.
 * The PAYMENT_SETUP_UNCONFIRMED title is covered in services/__tests__/errors.test.ts.
 */
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// The first render compiles the whole booking screen; on a shared CI runner that alone took
// just over Jest's 5 s default (PR 716 run 47515067371). The assertions do not wait on time.
jest.setTimeout(20_000);

jest.mock('@/services/api-client', () => ({ apiClient: { post: jest.fn(async () => ({})) } }));
jest.mock('@/services/http', () => ({ getParsed: async () => [] }));

describe('amountLabel', () => {
  const base = { totalMinor: 144024 };
  it.each([
    ['CANCELLED', { status: 'REQUIRES_PAYMENT' }, 'Total'],
    ['CANCELLED', { status: 'FAILED' }, 'Total'],
    ['EXPIRED', { status: 'PROCESSING' }, 'Total'],
    ['PENDING_PAYMENT', { status: 'REQUIRES_PAYMENT' }, 'Total'],
    ['CANCELLED', null, 'Total'],
    ['CONFIRMED', { status: 'SUCCEEDED' }, 'Paid'],
    ['REFUNDED', { status: 'REFUNDED' }, 'Paid'],
    ['PARTIALLY_REFUNDED', { status: 'PARTIALLY_REFUNDED' }, 'Paid'],
    ['CANCELLED', { status: 'REFUNDED' }, 'Paid'],
    ['CONFIRMED', null, 'Paid'],
  ] as const)('%s with payment %j says %s', (status, payment, expected) => {
    expect(amountLabel({ ...base, status, payment: payment ?? null })).toBe(expected);
  });

  it('a free booking never says Paid', () => {
    expect(amountLabel({ status: 'CONFIRMED', payment: null, totalMinor: 0 })).toBe('Total');
  });
});

describe('releasing an unpaid hold', () => {
  it('does not promise the buyer was not charged', async () => {
    const booking = {
      id: 'b1',
      eventId: 'e1',
      eventSessionId: 's1',
      reference: null,
      buyerName: 'Demo Customer',
      buyerEmail: 'demo@eticketsgo.test',
      status: 'PENDING_PAYMENT',
      currency: 'INR',
      subtotalMinor: 139700,
      bookingFeeMinor: 1500,
      paymentFeeMinor: 2824,
      discountMinor: 0,
      customerFeeMinor: 0,
      totalMinor: 144024,
      holdExpiresAt: new Date(Date.now() + 300_000).toISOString(),
      confirmedAt: null,
      cancelledAt: null,
      createdAt: new Date().toISOString(),
      event: { title: 'Festival', slug: 'festival', refundsEnabled: true },
      eventSession: { startsAt: new Date(Date.now() + 86_400_000 * 30).toISOString() },
      _count: { tickets: 0 },
      payment: { status: 'REQUIRES_PAYMENT', provider: 'RAZORPAY' },
      tickets: [],
    } as unknown as BookingDetail;
    await render(
      <SafeAreaProvider
        initialMetrics={{
          frame: { x: 0, y: 0, width: 390, height: 844 },
          insets: { top: 0, left: 0, right: 0, bottom: 0 },
        }}
      >
        <QueryClientProvider client={new QueryClient()}>
          <BookingManage booking={booking} />
        </QueryClientProvider>
      </SafeAreaProvider>,
    );
    expect(screen.getByText('Release my tickets')).toBeTruthy();
    expect(screen.queryByText(/not been charged/)).toBeNull();
    expect(screen.getByText(/refund it\s+in full/)).toBeTruthy();
  });
});
