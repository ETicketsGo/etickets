import { describe, expect, it } from 'vitest';
import type { PayoutDeskRow, PayoutSummaryCurrency } from './api';
import { deskFigures, summaryFigures } from './payout-readiness';

const funds = (proven: boolean) => ({
  paymentCount: 15,
  settledCount: proven ? 15 : 6,
  requiredMinor: 564_570,
  settledMinor: proven ? 564_570 : 244_188,
  waitingMinor: proven ? 0 : 320_382,
  unbackedBookingCount: 0,
  proven,
  expectedBy: proven ? null : '2099-12-02',
});

const row = (over: Partial<PayoutDeskRow>): PayoutDeskRow =>
  ({
    availableMinor: 553_500,
    heldMinor: 0,
    inPayoutMinor: 0,
    nextStep: 'PREPARE',
    ...over,
  }) as PayoutDeskRow;

describe('payout readiness', () => {
  it('never calls money ready while the provider has not paid the platform (Stitch, 6 of 15)', () => {
    const f = deskFigures(
      row({ nextStep: 'WAIT_FOR_FUNDS', readyMinor: 0, availableFunds: funds(false) }),
    );
    expect(f).toMatchObject({
      status: 'WAITING_FOR_PROVIDER',
      pastHold: 553_500,
      ready: 0,
      settledCount: 6,
      paymentCount: 15,
      waitingMinor: 320_382,
      expectedBy: '2099-12-02',
    });
  });

  it('calls an estimate that has passed overdue, never received', () => {
    const late = { ...funds(false), expectedBy: '2020-01-02' };
    const f = deskFigures(row({ nextStep: 'WAIT_FOR_FUNDS', readyMinor: 0, availableFunds: late }));
    expect(f).toMatchObject({ status: 'WAITING_FOR_PROVIDER', overdue: true, ready: 0 });
    expect(deskFigures(row({ readyMinor: 0, availableFunds: funds(false) })).overdue).toBe(false);
  });

  it('is ready once every payment is settled', () => {
    const f = deskFigures(row({ readyMinor: 553_500, availableFunds: funds(true) }));
    expect(f).toMatchObject({ status: 'READY', ready: 553_500, waitingForProvider: false });
  });

  it('reads the organizer summary the same way', () => {
    const c = {
      currency: 'INR',
      net: 553_500,
      pending: 0,
      held: 0,
      paid: 0,
      ready: 0,
      funds: funds(false),
    } as unknown as PayoutSummaryCurrency;
    expect(summaryFigures(c)).toMatchObject({ status: 'WAITING_FOR_PROVIDER', ready: 0 });
    expect(summaryFigures({ ...c, ready: 553_500, funds: funds(true) })).toMatchObject({
      status: 'READY',
      ready: 553_500,
    });
    expect(summaryFigures({ ...c, net: 0, paid: 553_500, paidExternally: 553_500 })).toMatchObject({
      status: 'NOTHING_DUE',
      paidExternally: 553_500,
    });
  });
});
