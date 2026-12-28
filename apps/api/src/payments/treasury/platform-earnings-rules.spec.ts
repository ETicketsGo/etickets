import {
  bankPayoutStateFor,
  companyAvailableMinor,
  liabilityBucket,
  platformPayoutStatusOf,
  reserveMinor,
  settlementOutstandingMinor,
  sweepDateOf,
  sweepDecision,
  sweepIdempotencyKey,
  type SettlementLiabilityInput,
} from './platform-earnings-rules';

/** A small seeded generator, so a property failure is reproducible. */
function rng(seed: number) {
  let s = seed >>> 0;
  return (max: number) => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s % (max + 1);
  };
}

const base: SettlementLiabilityInput = {
  payoutMode: 'AUTOMATIC',
  status: 'HELD',
  grossSalesMinor: 10_000,
  refundsMinor: 0,
  disputesMinor: 0,
  transferredMinor: 0,
  providerTransferId: null,
  manualPaidMinor: 0,
};

describe('settlementOutstandingMinor: organizer money still in the platform balance', () => {
  it('automatic, nothing transferred: the whole owed amount', () => {
    expect(settlementOutstandingMinor(base)).toBe(10_000);
  });

  it('automatic, refunds and disputes come off; transfers come off', () => {
    expect(
      settlementOutstandingMinor({
        ...base,
        refundsMinor: 2_000,
        disputesMinor: 500,
        transferredMinor: 3_000,
      }),
    ).toBe(4_500);
  });

  it('fully transferred, then partly refunded and reversed: nothing left', () => {
    // 6000 sent, 2000 refunded and reversed -> transferred 4000.
    expect(
      settlementOutstandingMinor({
        ...base,
        grossSalesMinor: 6_000,
        refundsMinor: 2_000,
        transferredMinor: 4_000,
      }),
    ).toBe(0);
  });

  it('a failed reversal (platform is owed) never goes negative', () => {
    expect(
      settlementOutstandingMinor({
        ...base,
        grossSalesMinor: 6_000,
        refundsMinor: 2_000,
        transferredMinor: 6_000,
      }),
    ).toBe(0);
  });

  it('manual path: only PAID manual payouts reduce it; a transfer amount is ignored', () => {
    const m = { ...base, payoutMode: 'MANUAL' as const, transferredMinor: 9_999 };
    expect(settlementOutstandingMinor(m)).toBe(10_000);
    expect(settlementOutstandingMinor({ ...m, manualPaidMinor: 7_000 })).toBe(3_000);
    expect(settlementOutstandingMinor({ ...m, manualPaidMinor: 12_000 })).toBe(0);
  });

  it('a MANUAL row that has a provider transfer is on the provider path', () => {
    expect(
      settlementOutstandingMinor({
        ...base,
        payoutMode: 'MANUAL',
        providerTransferId: 'tr_1',
        transferredMinor: 10_000,
      }),
    ).toBe(0);
  });
});

describe('liabilityBucket', () => {
  it('splits held, due and manual', () => {
    expect(
      liabilityBucket({ payoutMode: 'AUTOMATIC', status: 'HELD', providerTransferId: null }),
    ).toBe('AUTOMATIC_HELD');
    expect(
      liabilityBucket({ payoutMode: 'AUTOMATIC', status: 'BLOCKED', providerTransferId: null }),
    ).toBe('AUTOMATIC_HELD');
    expect(
      liabilityBucket({ payoutMode: 'AUTOMATIC', status: 'ELIGIBLE', providerTransferId: null }),
    ).toBe('AUTOMATIC_DUE');
    expect(
      liabilityBucket({ payoutMode: 'AUTOMATIC', status: 'FAILED', providerTransferId: null }),
    ).toBe('AUTOMATIC_DUE');
    expect(
      liabilityBucket({ payoutMode: 'MANUAL', status: 'HELD', providerTransferId: null }),
    ).toBe('MANUAL_UNPAID');
  });
});

describe('reserve', () => {
  it('fixed floor plus a share of recent sales, rounded up', () => {
    expect(reserveMinor({ recentCapturedMinor: 10_001, bps: 500, fixedMinor: 1_000 })).toBe(
      1_000 + 501,
    );
    expect(reserveMinor({ recentCapturedMinor: 0, bps: 500, fixedMinor: 0 })).toBe(0);
    expect(reserveMinor({ recentCapturedMinor: -50, bps: 99_999, fixedMinor: -5 })).toBe(0);
    expect(reserveMinor({ recentCapturedMinor: 100, bps: 99_999, fixedMinor: 0 })).toBe(100);
  });
});

describe('companyAvailableMinor', () => {
  it('available minus organizer money minus open refunds minus reserve', () => {
    expect(
      companyAvailableMinor({
        availableMinor: 50_000,
        organizerLiabilityMinor: 30_000,
        refundLiabilityMinor: 2_000,
        reserveMinor: 3_000,
      }),
    ).toBe(15_000);
  });

  it('never negative when organizers are owed more than the balance holds', () => {
    expect(
      companyAvailableMinor({
        availableMinor: 10_000,
        organizerLiabilityMinor: 30_000,
        refundLiabilityMinor: 0,
        reserveMinor: 0,
      }),
    ).toBe(0);
  });

  it('a negative input never adds money', () => {
    expect(
      companyAvailableMinor({
        availableMinor: 10_000,
        organizerLiabilityMinor: -5_000,
        refundLiabilityMinor: -1,
        reserveMinor: -1,
      }),
    ).toBe(10_000);
  });
});

describe('sweepDecision', () => {
  it('pays the company funds when above the minimum', () => {
    expect(
      sweepDecision({
        companyAvailableMinor: 1_500,
        availableBySource: { card: 9_000 },
        minPayoutMinor: 100,
      }),
    ).toEqual({
      pay: true,
      amountMinor: 1_500,
      sourceType: null,
    });
  });

  it('nothing and below-minimum are not paid', () => {
    expect(
      sweepDecision({ companyAvailableMinor: 0, availableBySource: null, minPayoutMinor: 100 }),
    ).toMatchObject({
      pay: false,
      reason: 'NOTHING_TO_PAY',
    });
    expect(
      sweepDecision({ companyAvailableMinor: 99, availableBySource: null, minPayoutMinor: 100 }),
    ).toMatchObject({
      pay: false,
      reason: 'BELOW_MINIMUM',
    });
  });

  it('with several source balances, names the largest and never exceeds it', () => {
    expect(
      sweepDecision({
        companyAvailableMinor: 5_000,
        availableBySource: { card: 3_000, bank_account: 1_000 },
        minPayoutMinor: 100,
      }),
    ).toEqual({ pay: true, amountMinor: 3_000, sourceType: 'card' });
  });
});

describe('PROPERTY: the sweep never pays out organizer or buyer money', () => {
  it('for 5000 random positions, payout <= available - liabilities - refunds - reserve, and >= 0', () => {
    const r = rng(20261217);
    for (let i = 0; i < 5_000; i++) {
      // Random settlements of every shape.
      const settlements = Array.from({ length: r(6) }, () => {
        const gross = r(100_000);
        const refunds = r(gross);
        const disputes = r(Math.max(0, gross - refunds));
        const manual = r(1) === 1;
        return settlementOutstandingMinor({
          payoutMode: manual ? 'MANUAL' : 'AUTOMATIC',
          status: ['HELD', 'ELIGIBLE', 'FAILED', 'TRANSFERRED', 'BLOCKED'][r(4)],
          grossSalesMinor: gross,
          refundsMinor: refunds,
          disputesMinor: disputes,
          transferredMinor: r(gross),
          providerTransferId: r(1) ? 'tr_x' : null,
          manualPaidMinor: r(gross),
        });
      });
      const organizer = settlements.reduce((a, b) => a + b, 0);
      const refunds = r(5_000);
      const reserve = reserveMinor({
        recentCapturedMinor: r(200_000),
        bps: r(2_000),
        fixedMinor: r(1_000),
      });
      const available = r(400_000);
      const card = r(1) ? available : r(available);
      const company = companyAvailableMinor({
        availableMinor: available,
        organizerLiabilityMinor: organizer,
        refundLiabilityMinor: refunds,
        reserveMinor: reserve,
      });
      const d = sweepDecision({
        companyAvailableMinor: company,
        availableBySource: r(1) ? { card, bank_account: available - card } : { card: available },
        minPayoutMinor: 1 + r(200),
      });
      const paid = d.pay ? d.amountMinor : 0;
      expect(paid).toBeGreaterThanOrEqual(0);
      // What stays in Stripe always covers every organizer, every open refund and the reserve.
      if (paid > 0) {
        expect(available - paid).toBeGreaterThanOrEqual(organizer + refunds + reserve);
      }
      expect(paid).toBeLessThanOrEqual(available);
    }
  });
});

describe('sweep identity', () => {
  it('one key per provider, currency and UTC day', () => {
    const d = sweepDateOf(new Date('2026-12-17T23:59:59Z'));
    expect(d).toBe('2026-12-17');
    expect(sweepDateOf(new Date('2026-12-18T00:00:00Z'))).toBe('2026-12-18');
    expect(sweepIdempotencyKey('stripe', 'USD', d)).toBe(
      'etg_platform_sweep_stripe_usd_2026-12-17',
    );
  });

  it('maps Stripe payout statuses', () => {
    expect(platformPayoutStatusOf('paid')).toBe('PAID');
    expect(platformPayoutStatusOf('failed')).toBe('FAILED');
    expect(platformPayoutStatusOf('canceled')).toBe('CANCELED');
    expect(platformPayoutStatusOf('in_transit')).toBe('IN_TRANSIT');
    expect(platformPayoutStatusOf('pending')).toBe('PENDING');
    expect(platformPayoutStatusOf(undefined)).toBe('PENDING');
  });
});

describe('bankPayoutStateFor: transfer vs bank, shown separately', () => {
  const p = (over: Partial<Parameters<typeof bankPayoutStateFor>[2][number]>) => ({
    providerPayoutId: 'po_1',
    status: 'paid',
    arrivalDate: new Date('2026-12-19T00:00:00Z'),
    paidAt: new Date('2026-12-19T00:00:00Z'),
    failureMessage: null,
    failureCode: null,
    transferIds: ['tr_1'],
    providerCreatedAt: new Date('2026-12-18T00:00:00Z'),
    ...over,
  });

  it('not transferred / not confirmed', () => {
    expect(bankPayoutStateFor(null, false, [])).toEqual({ state: 'NOT_TRANSFERRED' });
    expect(bankPayoutStateFor('tr_1', false, [p({})])).toEqual({ state: 'NOT_TRANSFERRED' });
  });

  it('transferred, no payout carries it yet: in the Stripe account', () => {
    expect(bankPayoutStateFor('tr_1', true, [p({ transferIds: ['tr_other'] })])).toEqual({
      state: 'IN_STRIPE_ACCOUNT',
    });
  });

  it('paid to bank with the date; on the way with the expected date; failed with the reason', () => {
    expect(bankPayoutStateFor('tr_1', true, [p({})])).toEqual({
      state: 'PAID_TO_BANK',
      paidOn: '2026-12-19',
      payoutId: 'po_1',
    });
    expect(bankPayoutStateFor('tr_1', true, [p({ status: 'in_transit', paidAt: null })])).toEqual({
      state: 'ON_THE_WAY',
      expectedOn: '2026-12-19',
      payoutId: 'po_1',
    });
    expect(
      bankPayoutStateFor('tr_1', true, [
        p({ status: 'failed', failureMessage: 'The bank account has been closed.' }),
      ]),
    ).toEqual({
      state: 'BANK_PAYOUT_FAILED',
      reason: 'The bank account has been closed.',
      payoutId: 'po_1',
    });
  });

  it('the newest payout carrying the transfer decides (a failure followed by a retry)', () => {
    const failed = p({
      providerPayoutId: 'po_old',
      status: 'failed',
      providerCreatedAt: new Date('2026-12-18'),
    });
    const retried = p({
      providerPayoutId: 'po_new',
      status: 'paid',
      providerCreatedAt: new Date('2026-12-20'),
    });
    expect(bankPayoutStateFor('tr_1', true, [failed, retried])).toMatchObject({
      state: 'PAID_TO_BANK',
      payoutId: 'po_new',
    });
  });
});
