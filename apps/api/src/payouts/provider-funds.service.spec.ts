import { ProviderFundsService } from './provider-funds.service';

/*
  Which of a payout's payments the provider has settled. GET only towards the provider, never
  "settled" without the provider saying so, and a provider that does not answer reads as unknown,
  not as pending. What the provider calls settled is recorded once, as evidence, and not re-asked.
*/
function make(payments: Array<Record<string, unknown>>, config: Record<string, string> = {}) {
  const prisma = {
    payout: { findUnique: jest.fn().mockResolvedValue({ id: 'po1', currency: 'INR' }) },
    payoutAllocation: { findMany: jest.fn().mockResolvedValue([{ bookingId: 'b1' }]) },
    payment: { findMany: jest.fn().mockResolvedValue(payments) },
  };
  return new ProviderFundsService(prisma as never, { get: (k: string) => config[k] } as never);
}

const rzp = (id: string, amountMinor: number) => ({
  provider: 'razorpay',
  providerRef: id,
  providerPaymentIntentId: null,
  amountMinor,
  paidAt: new Date('2026-11-25T10:19:00Z'),
  booking: { reference: `REF-${id}` },
});

describe('ProviderFundsService', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  it('Razorpay: settled by the recon report, the rest pending; GET only', async () => {
    const calls: Array<{ url: string; method?: string }> = [];
    global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method });
      const day = new URL(url).searchParams.get('day');
      const items =
        day === '27'
          ? [{ type: 'payment', entity_id: 'pay_A', settled: true, settlement_id: 'setl_1' }]
          : [];
      return { ok: true, json: async () => ({ items }) } as Response;
    }) as never;
    const svc = make([rzp('pay_A', 25398), rzp('pay_B', 71298)], {
      RAZORPAY_KEY_ID: 'rzp_test_x',
      RAZORPAY_KEY_SECRET: 's',
    });
    const r = await svc.forPayout('po1', new Date('2026-11-29T08:00:00Z'));
    expect(r.items.map((i) => [i.providerRef, i.state, i.detail])).toEqual([
      ['pay_A', 'SETTLED', 'setl_1'],
      ['pay_B', 'PENDING', null],
    ]);
    expect(r.settledMinor).toBe(25398);
    expect(r.pendingMinor).toBe(71298);
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
    expect(
      calls.every((c) =>
        c.url.startsWith('https://api.razorpay.com/v1/settlements/recon/combined'),
      ),
    ).toBe(true);
  });

  it('Razorpay not answering: unknown, never pending or settled', async () => {
    global.fetch = jest.fn(async () => ({ ok: false, status: 502 }) as Response) as never;
    const svc = make([rzp('pay_A', 100)], { RAZORPAY_KEY_ID: 'k', RAZORPAY_KEY_SECRET: 's' });
    const r = await svc.forPayout('po1', new Date('2026-11-29T08:00:00Z'));
    expect(r.items[0].state).toBe('UNKNOWN');
    expect(r.unknownMinor).toBe(100);
    expect(r.notes.join(' ')).toMatch(/did not answer/);
  });

  it('no keys: says so, and calls nobody', async () => {
    global.fetch = jest.fn() as never;
    const r = await make([rzp('pay_A', 100)]).forPayout('po1');
    expect(global.fetch).not.toHaveBeenCalled();
    expect(r.items[0].state).toBe('UNKNOWN');
    expect(r.notes.join(' ')).toMatch(/No Razorpay keys/);
  });

  it('Stripe: available is settled, pending carries its available-on date', async () => {
    global.fetch = jest.fn(async (url: string) => {
      const pi = decodeURIComponent(url.split('/payment_intents/')[1].split('?')[0]);
      const status = pi === 'pi_A' ? 'available' : 'pending';
      return {
        ok: true,
        json: async () => ({
          latest_charge: { balance_transaction: { status, available_on: 1_796_000_000 } },
        }),
      } as Response;
    }) as never;
    const svc = make(
      [
        {
          provider: 'stripe',
          providerRef: 'ch_1',
          providerPaymentIntentId: 'pi_A',
          amountMinor: 3600,
          booking: null,
        },
        {
          provider: 'stripe',
          providerRef: 'pi_B',
          providerPaymentIntentId: null,
          amountMinor: 1000,
          booking: null,
        },
      ],
      { STRIPE_SECRET_KEY: 'sk_test_x' },
    );
    const r = await svc.forPayout('po1');
    expect(r.items.map((i) => [i.providerRef, i.state])).toEqual([
      ['pi_A', 'SETTLED'],
      ['pi_B', 'PENDING'],
    ]);
    expect(r.items[1].detail).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(JSON.stringify(r)).not.toContain('sk_test_x');
  });

  it('records what the provider settled, and never asks again about a payment already proven', async () => {
    const calls: string[] = [];
    global.fetch = jest.fn(async (url: string) => {
      calls.push(url);
      return {
        ok: true,
        json: async () => ({
          items: [{ type: 'payment', entity_id: 'pay_B', settled: true, settlement_id: 'setl_2' }],
        }),
      } as Response;
    }) as never;
    const createMany = jest.fn().mockResolvedValue({ count: 1 });
    const proven = {
      ...rzp('pay_A', 500),
      id: 'p_A',
      providerSettlement: { settlementRef: 'setl_1' },
    };
    const unproven = { ...rzp('pay_B', 700), id: 'p_B', providerSettlement: null };
    const svc = new ProviderFundsService(
      {
        payout: { findUnique: jest.fn().mockResolvedValue({ id: 'po1', currency: 'INR' }) },
        payoutAllocation: { findMany: jest.fn().mockResolvedValue([{ bookingId: 'b1' }]) },
        payment: { findMany: jest.fn().mockResolvedValue([proven, unproven]) },
        paymentProviderSettlement: { createMany },
      } as never,
      { get: (k: string) => ({ RAZORPAY_KEY_ID: 'k', RAZORPAY_KEY_SECRET: 's' })[k] } as never,
    );
    const r = await svc.forPayout('po1', new Date('2026-11-29T08:00:00Z'));
    expect(r.settledMinor).toBe(1200);
    expect(r.items.find((i) => i.providerRef === 'pay_A')).toMatchObject({
      state: 'SETTLED',
      detail: 'setl_1',
    });
    // Only the unproven payment is written, keyed by its payment id, insert-only.
    expect(createMany).toHaveBeenCalledTimes(1);
    expect(createMany).toHaveBeenCalledWith({
      data: [
        {
          paymentId: 'p_B',
          provider: 'razorpay',
          settlementRef: 'setl_2',
          amountMinor: 700,
          source: 'RAZORPAY_RECON',
        },
      ],
      skipDuplicates: true,
    });
    expect(calls.length).toBeGreaterThan(0);

    // Everything proven: the provider is not called at all.
    global.fetch = jest.fn() as never;
    const quiet = new ProviderFundsService(
      {
        payout: { findUnique: jest.fn().mockResolvedValue({ id: 'po1', currency: 'INR' }) },
        payoutAllocation: { findMany: jest.fn().mockResolvedValue([{ bookingId: 'b1' }]) },
        payment: { findMany: jest.fn().mockResolvedValue([proven]) },
        paymentProviderSettlement: { createMany },
      } as never,
      { get: () => 'x' } as never,
    );
    expect((await quiet.forPayout('po1')).pendingMinor).toBe(0);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
