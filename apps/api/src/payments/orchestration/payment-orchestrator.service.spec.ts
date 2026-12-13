import { PaymentOrchestrator } from './payment-orchestrator.service';
import { PaymentConfigService } from '../configuration/payment-config.service';
import { PaymentProviderRegistry } from './provider-registry';
import { PaymentProviderResolver } from '../provider/payment-provider.resolver';
import { PaymentErrorCode, PaymentProviderError } from '../domain/payment-errors';
import type { PaymentProvider } from '../provider/payment-provider.interface';

const OPS = {
  timeoutMs: 0,
  maxRetries: 1,
  retryBackoffMs: 1,
  circuitFailureThreshold: 5,
  circuitCooldownMs: 1000,
};

function provider(name: string, over: Partial<PaymentProvider> = {}): PaymentProvider {
  return {
    name,
    webhookSignatureHeader: 'x',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    capabilities: {} as any,
    createPayment: jest.fn().mockResolvedValue({
      providerRef: `${name}_pi`,
      clientActionUrl: 'u',
      status: 'REQUIRES_PAYMENT',
    }),
    verifyWebhook: jest.fn(),
    refund: jest.fn().mockResolvedValue({ providerRef: `${name}_rf`, status: 'COMPLETED' }),
    ...over,
  } as PaymentProvider;
}

function target(name: string) {
  return { provider: name, mode: 'LIVE', ops: OPS };
}

function make(opts: {
  env?: string;
  resolve?: () => unknown;
  registry?: Record<string, PaymentProvider>;
  /** Adapters the resolver can construct on demand (not yet in the registry). */
  buildable?: Record<string, PaymentProvider>;
  fallback?: PaymentProvider;
}) {
  const config = {
    environment: opts.env ?? 'LOCAL',
    resolveTarget: jest.fn(opts.resolve ?? (() => Promise.reject(new Error('no route')))),
  } as unknown as PaymentConfigService;
  const map = opts.registry ?? {};
  const registry = {
    get: (n: string) => map[n.toLowerCase()],
    has: (n: string) => Boolean(map[n.toLowerCase()]),
  } as unknown as PaymentProviderRegistry;
  // Mirrors PaymentProviderResolver.get: registry first, else construct, else throw.
  const resolver = {
    get: jest.fn((n: string) => {
      const found = map[n.toLowerCase()] ?? opts.buildable?.[n.toLowerCase()];
      if (!found) throw new Error(`Razorpay requires RAZORPAY_KEY_ID to be set.`);
      return found;
    }),
  } as unknown as PaymentProviderResolver;
  const fallback = opts.fallback ?? provider('mock');
  return {
    orch: new PaymentOrchestrator(config, registry, fallback, resolver),
    config,
    fallback,
    resolver,
  };
}

const input = {
  bookingId: 'b1',
  amountMinor: 1000,
  currency: 'INR',
  buyerEmail: 'x@y.z',
  idempotencyKey: 'b1',
};

describe('PaymentOrchestrator.createPayment', () => {
  it('routes to the resolved primary provider', async () => {
    const stripe = provider('stripe');
    const { orch } = make({
      resolve: () => Promise.resolve({ primary: target('stripe') }),
      registry: { stripe },
    });
    const res = await orch.createPayment({ currency: 'USD' }, input);
    expect(res.provider).toBe('stripe');
    expect(stripe.createPayment).toHaveBeenCalledTimes(1);
  });

  it('falls back to the default provider when config is unresolved (non-fail-closed)', async () => {
    const { orch, fallback } = make({ env: 'LOCAL' }); // resolveTarget rejects
    const res = await orch.createPayment({ currency: 'INR' }, input);
    expect(res.provider).toBe('mock');
    expect(fallback.createPayment).toHaveBeenCalledTimes(1);
  });

  it('fails over to the failover provider on a retryable primary error', async () => {
    const razor = provider('razorpay', {
      createPayment: jest
        .fn()
        .mockRejectedValue(
          new PaymentProviderError(PaymentErrorCode.PROVIDER_UNAVAILABLE, 'down', 'razorpay'),
        ),
    });
    const stripe = provider('stripe');
    const { orch } = make({
      resolve: () => Promise.resolve({ primary: target('razorpay'), failover: target('stripe') }),
      registry: { razorpay: razor, stripe },
    });
    const res = await orch.createPayment({ currency: 'INR' }, input);
    expect(res.provider).toBe('stripe');
  });

  it('fails closed (throws) in production when nothing routable is constructed', async () => {
    const { orch } = make({
      env: 'PRODUCTION',
      resolve: () => Promise.resolve({ primary: target('stripe') }), // stripe not in registry
      registry: {},
    });
    await expect(orch.createPayment({ currency: 'USD' }, input)).rejects.toBeTruthy();
  });

  it('rethrows fail-closed resolution errors in production', async () => {
    const { orch } = make({ env: 'PRODUCTION' }); // resolveTarget rejects
    await expect(orch.createPayment({ currency: 'USD' }, input)).rejects.toBeTruthy();
  });
});

describe('PaymentOrchestrator.refund', () => {
  it('refunds on the named owning provider', async () => {
    const stripe = provider('stripe');
    const { orch } = make({ registry: { stripe } });
    const res = await orch.refund({ providerRef: 'pi', amountMinor: 500 }, { provider: 'stripe' });
    expect(res.status).toBe('COMPLETED');
    expect(stripe.refund).toHaveBeenCalledTimes(1);
  });

  /*
    Right after a deploy the registry holds only the mock and the env-selected provider;
    Razorpay is added the first time something asks for it. A refund was the first thing to
    ask, found nothing, and was handed to the default provider — the mock on QA/UAT — which
    said COMPLETED while Razorpay never refunded anybody.
  */
  it('builds a named provider the registry does not hold yet, instead of using the default', async () => {
    const razorpay = provider('razorpay');
    const { orch, fallback } = make({ registry: {}, buildable: { razorpay } });
    const res = await orch.refund(
      { providerRef: 'pay_1', amountMinor: 500 },
      { provider: 'razorpay' },
    );
    expect(razorpay.refund).toHaveBeenCalledTimes(1);
    expect(fallback.refund).not.toHaveBeenCalled();
    expect(res.providerRef).toBe('razorpay_rf');
  });

  it('refuses rather than substituting the default when the named provider cannot be built', async () => {
    const { orch, fallback } = make({ registry: {} });
    await expect(
      orch.refund({ providerRef: 'pay_1', amountMinor: 500 }, { provider: 'razorpay' }),
    ).rejects.toMatchObject({ code: 'PAYMENT_PROVIDER_UNAVAILABLE' });
    expect(fallback.refund).not.toHaveBeenCalled();
  });

  it('refunds on the default provider when no owner is given', async () => {
    const { orch, fallback } = make({});
    await orch.refund({ providerRef: 'pi', amountMinor: 500 });
    expect(fallback.refund).toHaveBeenCalledTimes(1);
  });

  /*
    A timed-out refund call used to be sent twice more. The first may have landed with only
    its answer lost, so each retry could refund the customer again. It is sent once; the
    caller asks the provider what happened (refunds/refund-provider-call.ts).
  */
  it('never retries a refund call that timed out', async () => {
    const razorpay = provider('razorpay', {
      refund: jest
        .fn()
        .mockRejectedValue(
          new PaymentProviderError(PaymentErrorCode.PROVIDER_TIMEOUT, 'timed out', 'razorpay'),
        ),
    });
    const { orch } = make({ registry: { razorpay } });
    await expect(
      orch.refund(
        { providerRef: 'pay_1', amountMinor: 500, idempotencyKey: 'etg-rf-r1' },
        { provider: 'razorpay' },
      ),
    ).rejects.toMatchObject({ code: PaymentErrorCode.PROVIDER_TIMEOUT });
    expect(razorpay.refund).toHaveBeenCalledTimes(1);
  });

  it('passes the refund key through to the adapter', async () => {
    const stripe = provider('stripe');
    const { orch } = make({ registry: { stripe } });
    await orch.refund(
      { providerRef: 'pi', amountMinor: 500, idempotencyKey: 'etg-rf-r1' },
      { provider: 'stripe' },
    );
    expect(stripe.refund).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: 'etg-rf-r1' }),
    );
  });
});

describe('PaymentOrchestrator.findPaymentRefunds', () => {
  it("asks the owning provider for the payment's refunds", async () => {
    const records = [
      {
        refundRef: 'rfnd_1',
        amountMinor: 500,
        status: 'COMPLETED',
        idempotencyKey: 'etg-rf-r1',
        createdAt: null,
      },
    ];
    const razorpay = provider('razorpay', {
      findPaymentRefunds: jest.fn().mockResolvedValue(records),
    });
    const { orch } = make({ registry: { razorpay } });
    await expect(orch.findPaymentRefunds('pay_1', { provider: 'razorpay' })).resolves.toEqual(
      records,
    );
  });

  it('throws, never answers "none", when the adapter cannot be asked', async () => {
    const square = provider('square');
    const { orch } = make({ registry: { square } });
    await expect(orch.findPaymentRefunds('sq_1', { provider: 'square' })).rejects.toMatchObject({
      code: PaymentErrorCode.UNSUPPORTED,
    });
  });
});

describe('PaymentOrchestrator.getProcessingFee', () => {
  it('failing fee reads never open the breaker checkout uses', async () => {
    const stripe = provider('stripe', {
      getProcessingFee: jest
        .fn()
        .mockRejectedValue(
          new PaymentProviderError(PaymentErrorCode.PROVIDER_UNAVAILABLE, 'slow', 'stripe'),
        ),
    });
    const { orch } = make({
      resolve: () => Promise.resolve({ primary: target('stripe') }),
      registry: { stripe },
    });
    // A cancel preview asking ten slow fees at once.
    for (let i = 0; i < 10; i++) {
      await expect(
        orch.getProcessingFee(`pi_${i}`, { provider: 'stripe', maxRetries: 0, timeoutMs: 50 }),
      ).rejects.toBeTruthy();
    }
    const res = await orch.createPayment({ currency: 'USD' }, input);
    expect(res.provider).toBe('stripe');
    expect(stripe.createPayment).toHaveBeenCalledTimes(1);
  });
});
