import React from 'react';
import { renderHook } from '@testing-library/react-native';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { usePushTaps } from '../use-push-taps';

/**
 * A booking push must refresh that booking. Tapping "Your refund is complete" with the booking
 * already open showed the refund as still waiting and the ticket as valid, because nothing
 * re-read it (seen on a moto g31).
 */

type Listener = (arg: unknown) => void;
let mockTapListener: Listener | null = null;
let mockReceivedListener: Listener | null = null;
jest.mock('expo-notifications', () => ({
  getLastNotificationResponseAsync: () => Promise.resolve(null),
  addNotificationResponseReceivedListener: (fn: Listener) => {
    mockTapListener = fn;
    return { remove: () => undefined };
  },
  addNotificationReceivedListener: (fn: Listener) => {
    mockReceivedListener = fn;
    return { remove: () => undefined };
  },
}));

jest.mock('@/services/env', () => ({ env: { pushEnabled: true } }));

const mockOpenAppLink = jest.fn();
jest.mock('@/hooks/use-deep-links', () => ({
  openAppLink: (url: string) => mockOpenAppLink(url),
}));

const notification = (identifier: string, data: Record<string, string>) => ({
  request: { identifier, content: { data } },
});

async function setup() {
  const queryClient = new QueryClient();
  const invalidate = jest.spyOn(queryClient, 'invalidateQueries');
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  await renderHook(() => usePushTaps(), { wrapper });
  const keys = () => invalidate.mock.calls.map((c) => JSON.stringify(c[0]?.queryKey));
  return { keys };
}

const BOOKING_KEYS = [
  JSON.stringify(['bookings', 'detail', 'cmbooking12345']),
  JSON.stringify(['refunds', 'booking', 'cmbooking12345']),
  JSON.stringify(['bookings', 'list']),
  JSON.stringify(['tickets']),
];

beforeEach(() => {
  mockTapListener = null;
  mockReceivedListener = null;
  mockOpenAppLink.mockClear();
});

describe('usePushTaps', () => {
  it('refreshes the booking and opens it when a refund push is tapped', async () => {
    const { keys } = await setup();
    mockTapListener!({
      notification: notification('n1', {
        type: 'REFUND_COMPLETED',
        bookingId: 'cmbooking12345',
        path: 'booking/cmbooking12345',
      }),
    });
    expect(keys()).toEqual(BOOKING_KEYS);
    expect(mockOpenAppLink).toHaveBeenCalledWith('etickets://booking/cmbooking12345');
  });

  it('refreshes the booking when the push arrives with the app open', async () => {
    const { keys } = await setup();
    mockReceivedListener!(
      notification('n2', { type: 'SHOW_CHANGED', bookingId: 'cmbooking12345' }),
    );
    expect(keys()).toEqual(BOOKING_KEYS);
    expect(mockOpenAppLink).not.toHaveBeenCalled();
  });

  it('refreshes nothing for a push about no booking', async () => {
    const { keys } = await setup();
    mockTapListener!({
      notification: notification('n3', {
        type: 'FEEDBACK_REQUEST',
        eventSlug: 'boise-jazz-night',
        path: 'event/boise-jazz-night',
      }),
    });
    expect(keys()).toEqual([]);
    expect(mockOpenAppLink).toHaveBeenCalledWith('etickets://event/boise-jazz-night');
  });

  it('handles the same tap once', async () => {
    const { keys } = await setup();
    const tap = {
      notification: notification('n4', {
        bookingId: 'cmbooking12345',
        path: 'booking/cmbooking12345',
      }),
    };
    mockTapListener!(tap);
    mockTapListener!(tap);
    expect(keys()).toHaveLength(BOOKING_KEYS.length);
    expect(mockOpenAppLink).toHaveBeenCalledTimes(1);
  });
});
