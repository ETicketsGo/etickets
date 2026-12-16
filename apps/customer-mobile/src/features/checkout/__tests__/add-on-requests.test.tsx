import { type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { useCreateBooking, useQuote } from '../api';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * The quote and booking requests carry add-ons exactly as the website's do:
 * `addOns: [{ addOnId, quantity }]`, only when some were chosen.
 */

const mockPost = jest.fn();
jest.mock('@/services/api-client', () => ({
  apiClient: { post: (...a: unknown[]) => mockPost(...a) },
}));
jest.mock('@/services/http', () => ({
  postParsed: (url: string, body: unknown) => mockPost(url, body),
  getParsed: jest.fn(),
}));
jest.mock('expo-web-browser', () => ({}));
jest.mock('expo-linking', () => ({ createURL: (p: string) => `etickets://${p}` }));
jest.mock('expo-crypto', () => ({ randomUUID: () => 'k' }));

const fees = {
  currency: 'USD',
  subtotalMinor: 100,
  discountMinor: 0,
  netSubtotalMinor: 100,
  bookingFeeMinor: 0,
  paymentFeeMinor: 0,
  customerFeeMinor: 0,
  organizerFeeMinor: 0,
  totalMinor: 100,
};

function wrapper() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

describe('quote with add-ons', () => {
  beforeEach(() => jest.clearAllMocks());
  const items = [{ ticketTypeId: 't1', quantity: 2 }];
  const addOns = [{ addOnId: 'a1', quantity: 1 }];

  it('sends the add-ons beside the items', async () => {
    mockPost.mockResolvedValue({ fees });
    const { result } = await renderHook(() => useQuote('s1', items, null, { addOns }), {
      wrapper: wrapper(),
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockPost).toHaveBeenCalledWith('/bookings/quote', {
      eventSessionId: 's1',
      items,
      addOns,
    });
  });

  it('omits the field when there are none, as before', async () => {
    mockPost.mockResolvedValue({ fees });
    const { result } = await renderHook(() => useQuote('s1', items, null), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockPost).toHaveBeenCalledWith('/bookings/quote', { eventSessionId: 's1', items });
  });

  it('prices add-ons alone, as the website does', async () => {
    mockPost.mockResolvedValue({ fees });
    const { result } = await renderHook(() => useQuote('s1', [], null, { addOns }), {
      wrapper: wrapper(),
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockPost).toHaveBeenCalledTimes(1);
  });

  it('asks for nothing when the cart is empty', async () => {
    const { result } = await renderHook(() => useQuote('s1', [], null), { wrapper: wrapper() });
    expect(result.current.fetchStatus).toBe('idle');
    expect(mockPost).not.toHaveBeenCalled();
  });
});

describe('booking with add-ons', () => {
  beforeEach(() => jest.clearAllMocks());

  it('posts the add-ons in the booking body, with the idempotency key as a header', async () => {
    mockPost.mockResolvedValue({
      data: { id: 'b1', status: 'PENDING_PAYMENT', currency: 'USD', holdExpiresAt: null, fees },
    });
    const { result } = await renderHook(() => useCreateBooking(), { wrapper: wrapper() });
    await act(async () => {
      await result.current.mutateAsync({
        eventSessionId: 's1',
        items: [{ ticketTypeId: 't1', quantity: 1 }],
        addOns: [{ addOnId: 'a1', quantity: 2 }],
        buyerName: 'A B',
        buyerEmail: 'a@test.test',
        idempotencyKey: 'key-1',
      });
    });
    expect(mockPost).toHaveBeenCalledWith(
      '/bookings',
      {
        eventSessionId: 's1',
        items: [{ ticketTypeId: 't1', quantity: 1 }],
        addOns: [{ addOnId: 'a1', quantity: 2 }],
        buyerName: 'A B',
        buyerEmail: 'a@test.test',
      },
      { headers: { 'idempotency-key': 'key-1' } },
    );
  });
});

describe('quote and booking with bundles', () => {
  beforeEach(() => jest.clearAllMocks());
  const items = [{ ticketTypeId: 't1', quantity: 2 }];
  const bundles = [{ bundleId: 'b1', quantity: 1 }];

  it('sends bundles beside add-ons, exactly as the website does', async () => {
    mockPost.mockResolvedValue({ fees });
    const addOns = [{ addOnId: 'a1', quantity: 1 }];
    const { result } = await renderHook(() => useQuote('s1', items, null, { addOns, bundles }), {
      wrapper: wrapper(),
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockPost).toHaveBeenCalledWith('/bookings/quote', {
      eventSessionId: 's1',
      items,
      addOns,
      bundles,
    });
  });

  it('prices a bundle alone, and omits the field when there are none', async () => {
    mockPost.mockResolvedValue({ fees });
    const first = await renderHook(() => useQuote('s1', [], null, { bundles }), {
      wrapper: wrapper(),
    });
    await waitFor(() => expect(first.result.current.isSuccess).toBe(true));
    expect(mockPost).toHaveBeenLastCalledWith('/bookings/quote', {
      eventSessionId: 's1',
      items: [],
      bundles,
    });
    const second = await renderHook(() => useQuote('s1', items, null), { wrapper: wrapper() });
    await waitFor(() => expect(second.result.current.isSuccess).toBe(true));
    expect(mockPost).toHaveBeenLastCalledWith('/bookings/quote', { eventSessionId: 's1', items });
  });

  it('posts the bundles in the booking body', async () => {
    mockPost.mockResolvedValue({
      data: { id: 'b1', status: 'PENDING_PAYMENT', currency: 'USD', holdExpiresAt: null, fees },
    });
    const { result } = await renderHook(() => useCreateBooking(), { wrapper: wrapper() });
    await act(async () => {
      await result.current.mutateAsync({
        eventSessionId: 's1',
        items,
        bundles,
        buyerName: 'A B',
        buyerEmail: 'a@test.test',
        idempotencyKey: 'key-2',
      });
    });
    expect(mockPost).toHaveBeenCalledWith(
      '/bookings',
      expect.objectContaining({ eventSessionId: 's1', items, bundles }),
      { headers: { 'idempotency-key': 'key-2' } },
    );
  });
});
