import { HttpStatus, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { AppException, ErrorCodes } from '../../common/errors';
import { AuditService } from '../../audit/audit.service';
import { MetricsService } from '../../metrics/metrics.service';
import { isFailClosed } from '../configuration/payment-environment';
import {
  PaymentConfigService,
  type PaymentContext,
  type ResolvedProviderTarget,
} from '../configuration/payment-config.service';
import {
  PAYMENT_PROVIDER,
  type CreatePaymentInput,
  type PaymentIntent,
  type PaymentProvider,
  type ProcessingFeeLookup,
  type ProviderRefundRecord,
  type RefundInput,
  type RefundResult,
} from '../provider/payment-provider.interface';
import { PaymentErrorCode, PaymentProviderError } from '../domain/payment-errors';
import { UnavailablePaymentProvider } from '../provider/unavailable-payment.provider';
import { CircuitBreaker } from './circuit-breaker';
import { PaymentProviderResolver } from '../provider/payment-provider.resolver';
import { PaymentProviderRegistry } from './provider-registry';
import { executeWithFailover, type ExecutionCandidate } from './resilient-executor';
import { logProviderFailure } from '../provider/provider-call-log';

/** Default operational controls used for the fallback/default provider path. */
const DEFAULT_OPS = {
  timeoutMs: 15_000,
  maxRetries: 2,
  retryBackoffMs: 500,
  circuitFailureThreshold: 5,
  circuitCooldownMs: 30_000,
};

export interface CreatePaymentResult {
  intent: PaymentIntent;
  provider: string;
}

/**
 * Payment orchestrator (ADR-021). Sits between the booking engine and the provider
 * adapters: it resolves the routed provider chain (primary + failover) for a
 * payment context, then executes the operation with per-provider circuit breaking,
 * bounded retries, timeouts and failover.
 *
 * Backward compatible: when runtime configuration cannot resolve a usable provider
 * (e.g. local/dev with only the dummy provider, or an unconfigured route) it falls
 * back to the env-selected default provider — exactly today's single-provider
 * behavior. In a fail-closed environment (staging/production) an unresolvable or
 * unavailable provider surfaces as an error instead of a silent fallback.
 */
@Injectable()
export class PaymentOrchestrator {
  private readonly logger = new Logger(PaymentOrchestrator.name);
  private readonly breakers = new Map<string, CircuitBreaker>();

  constructor(
    private readonly config: PaymentConfigService,
    private readonly registry: PaymentProviderRegistry,
    @Inject(PAYMENT_PROVIDER) private readonly defaultProvider: PaymentProvider,
    // Builds a named adapter on demand. The registry only holds adapters constructed since
    // boot, so a refund right after a deploy would otherwise not find Razorpay or Stripe.
    private readonly resolver: PaymentProviderResolver,
    @Optional() private readonly audit?: AuditService,
    @Optional() private readonly metrics?: MetricsService,
  ) {}

  /** Create a payment intent, routing + failing over per runtime configuration. */
  async createPayment(
    context: PaymentContext,
    input: CreatePaymentInput,
  ): Promise<CreatePaymentResult> {
    const targets = await this.resolveTargets(context);
    let used = '';
    const candidates: ExecutionCandidate<PaymentIntent>[] = targets.map((t) => ({
      provider: t.name,
      breaker: this.breakerFor(t.name, t.circuitFailureThreshold, t.circuitCooldownMs),
      timeoutMs: t.timeoutMs,
      maxRetries: t.maxRetries,
      retryBackoffMs: t.retryBackoffMs,
      run: async () => {
        const startedAt = Date.now();
        try {
          const intent = await t.provider.createPayment(input);
          used = t.name;
          return intent;
        } catch (err) {
          // Every attempt, retries and failover included, so a flapping provider is visible.
          logProviderFailure(this.logger, {
            provider: t.name,
            operation: 'createPayment',
            startedAt,
            error: err,
            bookingId: input.bookingId,
          });
          throw err;
        }
      },
    }));

    if (candidates.length > 1) {
      this.logger.log(
        `Payment routing for ${context.country ?? '*'}/${context.currency}: ${candidates
          .map((c) => c.provider)
          .join(' → ')}`,
      );
    }
    const intent = await executeWithFailover(candidates);

    // Failover safety: createPayment happens BEFORE any irreversible capture (which
    // is confirmed later via webhook), so failing over here never risks a double
    // charge. Record the decision + alert, preserving the original attempt.
    const primary = candidates[0]?.provider;
    if (used && primary && used !== primary) {
      this.logger.warn(`Payment failover: ${primary} → ${used} (pre-capture).`);
      this.metrics?.recordPaymentWebhook(used, 'failover');
      await this.audit?.record({
        action: 'PAYMENT_FAILOVER',
        entityType: 'Payment',
        entityId: input.bookingId,
        metadata: { originalProvider: primary, usedProvider: used, currency: input.currency },
      });
    }
    return { intent, provider: used };
  }

  /** Operator control: force a provider's circuit OPEN (activate failover away). */
  async activateFailover(provider: string, actor?: { userId?: string }): Promise<void> {
    this.breakerFor(provider, 5, 30_000).forceOpen();
    this.logger.warn(`Failover activated for '${provider}' (circuit forced OPEN).`);
    await this.audit?.record({
      actorUserId: actor?.userId,
      action: 'PAYMENT_FAILOVER_ACTIVATED',
      entityType: 'PaymentProvider',
      entityId: provider,
      metadata: { provider },
    });
  }

  /** Operator control: reset a provider's circuit to CLOSED (roll failover back). */
  async rollbackFailover(provider: string, actor?: { userId?: string }): Promise<void> {
    this.breakerFor(provider, 5, 30_000).reset();
    this.logger.log(`Failover rolled back for '${provider}' (circuit reset).`);
    await this.audit?.record({
      actorUserId: actor?.userId,
      action: 'PAYMENT_FAILOVER_ROLLED_BACK',
      entityType: 'PaymentProvider',
      entityId: provider,
      metadata: { provider },
    });
  }

  /**
   * Refund a captured payment. Refunds have provider affinity — the refund must go
   * to the provider that took the payment — so there is NO cross-provider failover,
   * only retry/timeout/circuit protection on that one provider.
   *
   * A NAMED provider is resolved (constructed if this process has not used it yet) and never
   * replaced by the default. The registry only holds adapters built since boot, so right after
   * a deploy a Razorpay refund used to fall through to the default provider — the mock on
   * QA/UAT — which reported COMPLETED while Razorpay never returned a rupee. A provider that
   * cannot be built is an error the refund must surface, not a reason to ask somebody else.
   */
  async refund(input: RefundInput, opts: { provider?: string } = {}): Promise<RefundResult> {
    const provider = opts.provider ? this.resolveNamed(opts.provider) : this.defaultProvider;
    const name = provider.name;
    const candidate: ExecutionCandidate<RefundResult> = {
      provider: name,
      breaker: this.breakerFor(
        name,
        DEFAULT_OPS.circuitFailureThreshold,
        DEFAULT_OPS.circuitCooldownMs,
      ),
      timeoutMs: DEFAULT_OPS.timeoutMs,
      /*
        NEVER retried here. This used to be `DEFAULT_OPS.maxRetries` (2): a refund call that
        timed out was sent twice more. A timeout does not mean the provider did nothing - the
        call may have landed and only its answer been lost - so each retry could pay the
        customer again. A refund call is now sent once; the caller settles a lost answer by
        asking the provider (`findPaymentRefunds`), and resends only under the same key and only
        when the provider shows no refund. See `refunds/refund-reconcile.ts`.
      */
      maxRetries: 0,
      retryBackoffMs: DEFAULT_OPS.retryBackoffMs,
      run: () => provider.refund(input),
    };
    return executeWithFailover([candidate]);
  }

  /**
   * Every refund the provider holds against a payment. A READ, so the usual retry and timeout
   * protection applies: it moves no money however many times it is sent.
   *
   * Throws when the provider cannot answer, including when its adapter has no lookup at all.
   * "No refunds" is an answer that permits a resend, so it must never stand in for "unknown".
   */
  async findPaymentRefunds(
    paymentRef: string,
    opts: { provider?: string } = {},
  ): Promise<ProviderRefundRecord[]> {
    const provider = opts.provider ? this.resolveNamed(opts.provider) : this.defaultProvider;
    if (typeof provider.findPaymentRefunds !== 'function') {
      throw new PaymentProviderError(
        PaymentErrorCode.UNSUPPORTED,
        `The payment provider '${provider.name}' cannot be asked for a payment's refunds.`,
        provider.name,
      );
    }
    return executeWithFailover([
      {
        provider: provider.name,
        breaker: this.breakerFor(
          provider.name,
          DEFAULT_OPS.circuitFailureThreshold,
          DEFAULT_OPS.circuitCooldownMs,
        ),
        timeoutMs: DEFAULT_OPS.timeoutMs,
        maxRetries: DEFAULT_OPS.maxRetries,
        retryBackoffMs: DEFAULT_OPS.retryBackoffMs,
        run: () => provider.findPaymentRefunds!(paymentRef),
      },
    ]);
  }

  /**
   * The processing fee the provider kept on a payment. A READ, with the usual retry and timeout
   * protection. Throws when the provider cannot answer, including an adapter with no lookup:
   * "could not ask" must never read as a fee of zero.
   */
  async getProcessingFee(
    paymentRef: string,
    opts: { provider?: string; timeoutMs?: number; maxRetries?: number } = {},
  ): Promise<ProcessingFeeLookup> {
    const provider = opts.provider ? this.resolveNamed(opts.provider) : this.defaultProvider;
    if (typeof provider.getProcessingFee !== 'function') {
      throw new PaymentProviderError(
        PaymentErrorCode.UNSUPPORTED,
        `The payment provider '${provider.name}' cannot be asked for a payment's processing fee.`,
        provider.name,
      );
    }
    return executeWithFailover([
      {
        provider: provider.name,
        /*
          Its own breaker: a slow fee read (a cancel preview asks up to ten at once) must never
          open the breaker checkout and refunds use, which would refuse payments that would work.
        */
        breaker: this.breakerFor(
          `${provider.name}:fee-read`,
          DEFAULT_OPS.circuitFailureThreshold,
          DEFAULT_OPS.circuitCooldownMs,
        ),
        // A preview asks with a short timeout and no retry; everyone else with the defaults.
        timeoutMs: opts.timeoutMs ?? DEFAULT_OPS.timeoutMs,
        maxRetries: opts.maxRetries ?? DEFAULT_OPS.maxRetries,
        retryBackoffMs: DEFAULT_OPS.retryBackoffMs,
        run: () => provider.getProcessingFee!(paymentRef),
      },
    ]);
  }

  /** The adapter for a provider that owns a payment, or an error — never a substitute. */
  private resolveNamed(name: string): PaymentProvider {
    try {
      return this.resolver.get(name);
    } catch (err) {
      throw new AppException(
        ErrorCodes.PAYMENT_PROVIDER_UNAVAILABLE,
        `The payment provider '${name}' that took this payment is not available to refund it. ${
          err instanceof Error ? err.message : ''
        }`.trim(),
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
  }

  /**
   * Resolve the ordered provider candidates for a context. Falls back to the default
   * provider when configuration cannot yield a usable adapter, unless the environment
   * must fail closed.
   */
  private async resolveTargets(context: PaymentContext): Promise<ResolvedCandidate[]> {
    const env = this.config.environment;
    let primaryName: string | undefined;
    let failoverName: string | undefined;
    let resolved: { primary: ResolvedProviderTarget; failover?: ResolvedProviderTarget } | null =
      null;
    try {
      const target = await this.config.resolveTarget(context);
      resolved = { primary: target.primary, failover: target.failover };
      primaryName = target.primary.provider;
      failoverName = target.failover?.provider;
    } catch (err) {
      // No route / disabled provider. Fail closed in staging/production.
      if (isFailClosed(env)) throw err;
      this.logger.warn(
        `Payment config unresolved in ${env}; using default provider. ${
          err instanceof Error ? err.message : ''
        }`,
      );
    }

    const candidates: ResolvedCandidate[] = [];
    if (resolved) {
      this.pushIfAvailable(candidates, primaryName, resolved.primary);
      this.pushIfAvailable(candidates, failoverName, resolved.failover);
    }

    if (candidates.length === 0) {
      if (isFailClosed(env)) {
        // A route resolved but no matching adapter is constructed in this process.
        throw new AppException(
          ErrorCodes.PAYMENT_PROVIDER_UNAVAILABLE,
          `No usable payment provider for ${context.currency} in ${env}.`,
          HttpStatus.SERVICE_UNAVAILABLE,
        );
      }
      candidates.push(this.defaultCandidate());
    }
    return candidates;
  }

  /**
   * Whether a payment in this currency could be taken right now, asked without creating
   * anything: the same resolution `createPayment` uses, so the answer cannot disagree with
   * what pressing Pay would do. A provider standing in for one that is still being activated
   * (`UnavailablePaymentProvider`) is not a usable one.
   */
  async providerAvailable(
    context: PaymentContext,
  ): Promise<{ available: boolean; provider?: string }> {
    try {
      const candidates = await this.resolveTargets(context);
      const usable = candidates.find((c) => !(c.provider instanceof UnavailablePaymentProvider));
      return usable ? { available: true, provider: usable.name } : { available: false };
    } catch {
      return { available: false };
    }
  }

  private pushIfAvailable(
    into: ResolvedCandidate[],
    name: string | undefined,
    target: ResolvedProviderTarget | undefined,
  ): void {
    if (!name || !target) return;
    const provider = this.registry.get(name);
    if (!provider) {
      this.logger.warn(`Routed provider '${name}' has no constructed adapter; skipping.`);
      return;
    }
    into.push({
      name: provider.name,
      provider,
      timeoutMs: target.ops.timeoutMs,
      maxRetries: target.ops.maxRetries,
      retryBackoffMs: target.ops.retryBackoffMs,
      circuitFailureThreshold: target.ops.circuitFailureThreshold,
      circuitCooldownMs: target.ops.circuitCooldownMs,
    });
  }

  private defaultCandidate(): ResolvedCandidate {
    return {
      name: this.defaultProvider.name,
      provider: this.defaultProvider,
      ...DEFAULT_OPS,
    };
  }

  private breakerFor(name: string, threshold: number, cooldownMs: number): CircuitBreaker {
    const key = name.toLowerCase();
    let breaker = this.breakers.get(key);
    if (!breaker) {
      breaker = new CircuitBreaker({ failureThreshold: threshold, cooldownMs });
      this.breakers.set(key, breaker);
    }
    return breaker;
  }

  /** Whether a provider's circuit breaker is currently OPEN (short-circuiting). */
  isCircuitOpen(name: string): boolean {
    const breaker = this.breakers.get(name.toLowerCase());
    return breaker ? !breaker.canAttempt() : false;
  }

  /** Current circuit state per known provider (for observability / readiness). */
  circuitStates(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [name, breaker] of this.breakers) out[name] = breaker.currentState();
    return out;
  }
}

interface ResolvedCandidate {
  name: string;
  provider: PaymentProvider;
  timeoutMs: number;
  maxRetries: number;
  retryBackoffMs: number;
  circuitFailureThreshold: number;
  circuitCooldownMs: number;
}
