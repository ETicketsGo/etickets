import { describe, expect, it } from 'vitest';
import type { SettlementDetail } from '@eticketsgo/web-kit';
import {
  effectiveTerms,
  explainPayout,
  payoutTimeline,
  explainSettlement,
  ledgerPosition,
  organizerEarningsMinor,
  payableFrom,
  settlementTimeline,
} from './finance-explain';

const fmt = (d: Date | string) => new Date(d).toISOString().slice(0, 10);

/** Shaped like Stitch and Spills on 29 Nov: 15 bookings, event today, automatic transfers off. */
function detail(over: Partial<SettlementDetail> = {}): SettlementDetail {
  return {
    id: 's1',
    organizationId: 'o1',
    eventId: 'e1',
    currency: 'inr',
    grossSalesMinor: 553500,
    refundsMinor: 0,
    disputesMinor: 0,
    platformFeesMinor: 11070,
    reserveMinor: 0,
    payableMinor: 0,
    transferredMinor: 0,
    providerTransferId: null,
    connectedAccountId: null,
    status: 'HELD',
    releasedAt: null,
    createdAt: '2026-11-25T10:20:06Z',
    event: { title: 'Stitch and Spills', status: 'PUBLISHED' },
    organization: { name: 'Stitch & Spills!' },
    eventEndsAt: '2026-11-29T09:30:00Z',
    payments: [
      {
        id: 'p1',
        amountMinor: 25398,
        organizerNetMinor: 24900,
        platformFeeMinor: 498,
        refundedMinor: 0,
        status: 'SUCCEEDED',
        paidAt: '2026-11-25T10:19:00Z',
      },
    ],
    automaticTransfers: { enabled: false, reason: 'Automatic payouts are switched off.' },
    ledgerPayouts: [],
    ...over,
  } as SettlementDetail;
}

const ctx = (now: string, over: { holdDays?: number | null; autoGenerate?: boolean } = {}) => ({
  holdDays: over.holdDays === undefined ? 7 : over.holdDays,
  autoGenerate: over.autoGenerate ?? false,
  now: new Date(now),
  fmt,
});

describe('effectiveTerms', () => {
  const settings = {
    environmentHoldDays: 7,
    platform: { holdDays: 5, autoGenerate: false },
    organizations: [{ organizationId: 'o2', holdDays: 0, autoGenerate: true }],
  } as never;
  it('takes the organizer override, then the platform row, then the environment', () => {
    expect(effectiveTerms(settings, 'o2')).toEqual({ holdDays: 0, autoGenerate: true });
    expect(effectiveTerms(settings, 'o1')).toEqual({ holdDays: 5, autoGenerate: false });
    expect(
      effectiveTerms({ environmentHoldDays: 7, platform: null, organizations: [] }, 'o1'),
    ).toEqual({ holdDays: 7, autoGenerate: false });
  });
  it('knows nothing before the terms load', () => {
    expect(effectiveTerms(undefined, 'o1')).toEqual({ holdDays: null, autoGenerate: null });
  });
});

describe('payableFrom', () => {
  it('is the last session end plus the hold, and unknown without either', () => {
    expect(payableFrom('2026-11-29T09:30:00Z', 7)?.toISOString()).toBe('2026-12-06T09:30:00.000Z');
    expect(payableFrom(null, 7)).toBeNull();
    expect(payableFrom('2026-11-29T09:30:00Z', null)).toBeNull();
  });
});

describe('explainSettlement, automatic transfers off (manual payouts)', () => {
  it('before the event ends: held, nobody acts, the earliest date is hedged', () => {
    const e = explainSettlement(detail(), ctx('2026-11-29T05:00:00Z'));
    expect(e.title).toBe('Held: the event has not finished');
    expect(e.who).toBe('Nobody yet');
    expect(e.when).toMatch(/^Earliest it can be paid: 2026-12-06, if the event ends as scheduled/);
    expect(e.why).toMatch(/7-day holding period/);
  });

  it('after the event, inside the hold: still held, with the date', () => {
    const e = explainSettlement(
      detail({ event: { title: 'x', status: 'COMPLETED' } }),
      ctx('2026-12-01T00:00:00Z'),
    );
    expect(e.title).toBe('Held: holding period');
    expect(e.when).toBe('Earliest it can be paid: 2026-12-06.');
  });

  it('after the hold with nothing raised: staff prepare it on the desk, or the organizer generates it', () => {
    const e = explainSettlement(
      detail({ event: { title: 'x', status: 'COMPLETED' } }),
      ctx('2026-12-07T00:00:00Z'),
    );
    expect(e.title).toBe('Ready: no payout raised yet');
    expect(e.who).toBe('A staff member with payout permission, or the organizer');
    expect(e.action).toMatch(/Admin > Payouts/);
    expect(e.action).toMatch(/Generate settlement/);
    expect(e.when).toBeNull();
  });

  it('says when automatic generation will raise it instead', () => {
    const e = explainSettlement(
      detail({ event: { title: 'x', status: 'COMPLETED' } }),
      ctx('2026-12-07T00:00:00Z', { autoGenerate: true }),
    );
    expect(e.action).toMatch(/next settlement run/);
  });

  it('a raised payout waits for someone to record the bank transfer', () => {
    const e = explainSettlement(
      detail({
        ledgerPayouts: [
          {
            id: 'po1',
            status: 'PENDING',
            netMinor: 553500,
            currency: 'INR',
            createdAt: '2026-12-06T10:00:00Z',
            paidAt: null,
            paidReference: null,
            allocatedToEventMinor: 553500,
          },
        ],
      }),
      ctx('2026-12-06T11:00:00Z'),
    );
    expect(e.title).toBe('Payout raised, waiting to be paid');
    expect(e.action).toMatch(/bank reference/);
  });

  it('paid in full reads as paid, with the date and reference', () => {
    const e = explainSettlement(
      detail({
        ledgerPayouts: [
          {
            id: 'po1',
            status: 'PAID',
            netMinor: 553500,
            currency: 'INR',
            createdAt: '2026-12-06T10:00:00Z',
            paidAt: '2026-12-06T12:00:00Z',
            paidReference: 'UTR123',
            allocatedToEventMinor: 553500,
          },
        ],
      }),
      ctx('2026-12-07T00:00:00Z'),
    );
    expect(e.tone).toBe('success');
    expect(e.why).toMatch(/on 2026-12-06 \(bank reference UTR123\)/);
  });

  it('never promises a date when the hold is unknown', () => {
    const e = explainSettlement(detail(), ctx('2026-11-29T05:00:00Z', { holdDays: null }));
    expect(e.when).toBeNull();
  });

  it('a block says it does not stop a bank-transfer payout', () => {
    const e = explainSettlement(
      detail({ status: 'BLOCKED', blockedReason: 'Chargeback risk' } as never),
      ctx('2026-12-07T00:00:00Z'),
    );
    expect(e.tone).toBe('error');
    expect(e.why).toBe('Reason recorded: Chargeback risk');
    expect(e.action).toMatch(/does not stop a bank-transfer payout/);
  });

  it('a cancelled event is never payable', () => {
    const e = explainSettlement(
      detail({ event: { title: 'x', status: 'CANCELLED' } }),
      ctx('2026-12-07T00:00:00Z'),
    );
    expect(e.title).toMatch(/cancelled/);
  });
});

describe('explainSettlement, automatic transfers on', () => {
  const auto = { automaticTransfers: { enabled: true, reason: null } };
  it('names who acts at each step', () => {
    expect(
      explainSettlement(detail({ ...auto, status: 'ELIGIBLE' }), ctx('2026-12-07')).who,
    ).toMatch(/may execute payouts/);
    expect(
      explainSettlement(detail({ ...auto, status: 'APPROVED' }), ctx('2026-12-07')).who,
    ).toMatch(/different staff member/);
    expect(
      explainSettlement(detail({ ...auto, status: 'TRANSFER_PROCESSING' }), ctx('2026-12-07')).who,
    ).toBe('The payment provider');
  });
});

describe('figures', () => {
  it('earnings are the organizer share less refunds and disputes, never below zero', () => {
    expect(organizerEarningsMinor(detail())).toBe(553500);
    expect(organizerEarningsMinor(detail({ refundsMinor: 24900, disputesMinor: 100 }))).toBe(
      553500 - 25000,
    );
    expect(organizerEarningsMinor(detail({ refundsMinor: 999999 }))).toBe(0);
  });

  it('the ledger counts this event’s share of a payout, or the whole legacy payout', () => {
    const pos = ledgerPosition(
      detail({
        ledgerPayouts: [
          {
            id: 'a',
            status: 'PAID',
            netMinor: 9,
            currency: 'INR',
            createdAt: '',
            paidAt: '',
            paidReference: null,
            allocatedToEventMinor: 5,
          },
          {
            id: 'b',
            status: 'PENDING',
            netMinor: 7,
            currency: 'INR',
            createdAt: '',
            paidAt: null,
            paidReference: null,
            allocatedToEventMinor: null,
          },
        ],
      }),
    );
    expect(pos.paidMinor).toBe(5);
    expect(pos.openMinor).toBe(7);
  });
});

describe('settlementTimeline', () => {
  it('manual: collected, event, hold, raised, paid - current step moves with time', () => {
    const before = settlementTimeline(detail(), ctx('2026-11-29T05:00:00Z'));
    expect(before.map((s) => [s.key, s.state])).toEqual([
      ['collected', 'done'],
      ['event', 'current'],
      ['hold', 'upcoming'],
      ['raised', 'upcoming'],
      ['paid', 'upcoming'],
    ]);
    expect(before[2].label).toBe('Holding period (7 days)');
    expect(before[2].detail).toBe('until 2026-12-06');

    const ready = settlementTimeline(detail(), ctx('2026-12-07T00:00:00Z'));
    expect(ready.find((s) => s.key === 'raised')?.state).toBe('current');
    // Nothing recorded yet: the last step is the transfer still to make, not a payment made.
    expect(ready.find((s) => s.key === 'paid')?.label).toBe('Bank transfer');
  });

  it('automatic: a failed transfer is the problem step', () => {
    const steps = settlementTimeline(
      detail({ automaticTransfers: { enabled: true, reason: null }, status: 'FAILED' }),
      ctx('2026-12-07T00:00:00Z'),
    );
    expect(steps.find((s) => s.key === 'transfer')?.state).toBe('problem');
  });
});

describe('explainPayout', () => {
  const money = (minor: number, cur: string) => `${cur} ${(minor / 100).toFixed(2)}`;
  const base = { netMinor: 553500, currency: 'INR' };
  it('ready: says recording does not send money, and where to send it', () => {
    const e = explainPayout(
      { ...base, status: 'PENDING', hold: null },
      { money, fmt, destination: 'HDFC Bank ••8083' },
    );
    expect(e.title).toBe('Ready to pay');
    expect(e.why).toMatch(/does not send money/);
    expect(e.action).toBe(
      'Send INR 5535.00 by bank transfer to HDFC Bank ••8083, then record it here with the bank reference.',
    );
  });
  it('held: the hold message, with who has to act', () => {
    const e = explainPayout(
      {
        ...base,
        status: 'PENDING',
        hold: { code: 'DESTINATION_PENDING_VERIFICATION', message: 'Not verified.' },
      },
      { money, fmt },
    );
    expect(e.tone).toBe('warning');
    expect(e.why).toBe('Not verified.');
    expect(e.who).toMatch(/verifies bank accounts/);
  });
  it('paid: date, reference and the sole-operator note', () => {
    const e = explainPayout(
      {
        ...base,
        status: 'PAID',
        paidAt: '2026-12-06T12:00:00Z',
        paidReference: 'UTR1',
        soleOperator: true,
      },
      { money, fmt },
    );
    expect(e.why).toBe(
      'Recorded as paid on 2026-12-06 with bank reference UTR1. Recorded under sole-operator controls (audited and alerted).',
    );
  });
  it('failed: nothing is lost', () => {
    const e = explainPayout(
      { ...base, status: 'FAILED', failureReason: 'Account closed' },
      { money, fmt },
    );
    expect(e.why).toBe('Recorded reason: Account closed');
    expect(e.action).toMatch(/next settlement/);
  });
  it('timeline marks the hold as the problem step', () => {
    const steps = payoutTimeline(
      { status: 'PENDING', createdAt: '2026-12-06T10:00:00Z', hold: { code: 'x' } },
      fmt,
    );
    expect(steps.map((s) => s.state)).toEqual(['done', 'problem', 'upcoming', 'upcoming']);
    const ready = payoutTimeline(
      { status: 'PENDING', createdAt: '2026-12-06T10:00:00Z', hold: null },
      fmt,
    );
    expect(ready.map((s) => s.state)).toEqual(['done', 'done', 'current', 'upcoming']);
  });
  it('timeline never says money was sent before a payment is recorded', () => {
    const sentWords = /sent outside|transfer sent|transferred/i;
    for (const hold of [null, { code: 'x' }]) {
      const step = payoutTimeline(
        { status: 'PENDING', createdAt: '2026-12-06T10:00:00Z', hold },
        fmt,
      ).find((s) => s.key === 'transfer')!;
      expect(`${step.label} ${step.detail}`).not.toMatch(sentWords);
      expect(step.detail).toMatch(/^Not sent/);
    }
    const paid = payoutTimeline(
      {
        status: 'PAID',
        createdAt: '2026-12-06T10:00:00Z',
        paidAt: '2026-12-07T10:00:00Z',
        paidReference: 'UTR123',
        hold: null,
      },
      fmt,
    ).find((s) => s.key === 'transfer')!;
    expect(paid).toMatchObject({
      label: 'Bank transfer sent',
      state: 'done',
      detail: 'UTR UTR123',
    });
    const failed = payoutTimeline(
      { status: 'FAILED', createdAt: '2026-12-06T10:00:00Z', hold: null },
      fmt,
    ).find((s) => s.key === 'transfer')!;
    expect(failed).toMatchObject({ label: 'Bank transfer failed', state: 'problem' });
  });

  it('timeline waits for the provider before the transfer, and does not blame the bank checks', () => {
    const steps = payoutTimeline(
      {
        status: 'PENDING',
        createdAt: '2026-12-06T10:00:00Z',
        hold: { code: 'PROVIDER_FUNDS_PENDING' },
        funds: { proven: false, settledCount: 6, paymentCount: 15 },
      },
      fmt,
    );
    expect(steps.map((s) => s.key)).toEqual(['raised', 'checks', 'funds', 'transfer', 'recorded']);
    expect(steps.find((s) => s.key === 'checks')).toMatchObject({ state: 'done', detail: null });
    expect(steps.find((s) => s.key === 'funds')).toMatchObject({
      label: 'Provider paid the platform',
      state: 'current',
      detail: 'Waiting: 6 of 15 payments settled',
    });
    expect(steps.find((s) => s.key === 'transfer')).toMatchObject({
      state: 'upcoming',
      detail: "Not sent: waiting for the provider's money",
    });
    const ready = payoutTimeline(
      {
        status: 'PENDING',
        createdAt: '2026-12-06T10:00:00Z',
        hold: null,
        funds: { proven: true, settledCount: 15, paymentCount: 15 },
      },
      fmt,
    );
    expect(ready.find((s) => s.key === 'funds')).toMatchObject({ state: 'done' });
    expect(ready.find((s) => s.key === 'transfer')?.detail).toBe(
      "Not sent yet: send it from the platform's bank",
    );
  });

  it('a funds hold is explained as waiting for the provider, not as a bank problem', () => {
    const e = explainPayout(
      {
        status: 'PENDING',
        netMinor: 553_500,
        currency: 'INR',
        hold: { code: 'PROVIDER_FUNDS_PENDING', message: 'Waiting for provider funds: ...' },
      },
      { money: (m) => String(m), fmt },
    );
    expect(e.tone).toBe('warning');
    expect(e.action).toMatch(/Do not send anything yet/);
    expect(e.who).toMatch(/payment provider/);
  });
});

describe('automatic payouts need no approval', () => {
  const auto = (over: Partial<SettlementDetail>) =>
    detail({
      payoutMode: 'AUTOMATIC',
      automaticTransfers: { enabled: true, reason: null },
      ...over,
    } as Partial<SettlementDetail>);

  it('a due automatic settlement is paid by the job, not approved by staff', () => {
    const e = explainSettlement(
      auto({
        status: 'ELIGIBLE',
        event: { title: 'x', status: 'COMPLETED' },
      } as Partial<SettlementDetail>),
      ctx('2026-12-17T10:00:00Z', { holdDays: 0 }),
    );
    expect(e.title).toMatch(/next automatic run/);
    expect(e.action).toMatch(/No approval/);
  });

  it('a refused automatic transfer says when it is tried again', () => {
    const e = explainSettlement(
      auto({
        status: 'FAILED',
        failureMessage: 'balance_insufficient',
        nextAutoAttemptAt: '2026-12-17T10:52:00Z',
        event: { title: 'x', status: 'COMPLETED' },
      } as Partial<SettlementDetail>),
      ctx('2026-12-17T10:30:00Z', { holdDays: 0 }),
    );
    expect(e.title).toMatch(/tried again/);
    expect(e.when).toBe('Next try: 2026-12-17.');
    expect(e.action).not.toMatch(/approve/i);
  });

  it('released to Razorpay but not settled is not called paid', () => {
    const e = explainSettlement(
      auto({
        status: 'TRANSFERRED',
        provider: 'razorpay',
        transferConfirmedAt: null,
        event: { title: 'x', status: 'COMPLETED' },
      } as Partial<SettlementDetail>),
      ctx('2026-12-17T10:30:00Z', { holdDays: 0 }),
    );
    expect(e.title).toBe('Released, waiting for the provider');
  });

  it('a Route payout with a carried below-minimum amount is never shown as paid in full', () => {
    const e = explainSettlement(
      auto({
        status: 'TRANSFERRED',
        provider: 'razorpay',
        currency: 'inr',
        transferConfirmedAt: '2026-12-16T10:00:00Z',
        owedBelowMinimumMinor: 50,
        event: { title: 'x', status: 'COMPLETED' },
      } as Partial<SettlementDetail>),
      ctx('2026-12-17T10:30:00Z', { holdDays: 0 }),
    );
    expect(e.title).toBe('Paid, Rs0.50 below the provider minimum is carried');
    expect(e.tone).toBe('warning');
  });

  it('after the last retry it asks the super admin to act', () => {
    const e = explainSettlement(
      auto({
        status: 'FAILED',
        nextAutoAttemptAt: null,
        event: { title: 'x', status: 'COMPLETED' },
      } as Partial<SettlementDetail>),
      ctx('2026-12-17T10:30:00Z', { holdDays: 0 }),
    );
    expect(e.title).toMatch(/needs attention/);
    expect(e.who).toBe('The super admin');
  });
});
