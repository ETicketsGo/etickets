import { describe, expect, it } from 'vitest';
import {
  bankOwnership,
  isManualRupeePayout,
  manualPayoutLine,
  settlementFundsNote,
  settlementStatusLabel,
  settlementStatusWords,
} from './manual-payouts';

describe('bankOwnership', () => {
  const company = {
    legalName: 'DeepTrics Software Solutions Pvt Ltd',
    legalEntityType: 'Private limited company',
  };

  it('a person named on a company account is a mismatch', () => {
    expect(bankOwnership({ holderName: 'Srinivasa Rao M', ...company })).toBe('MISMATCH');
  });

  it('the company name, spelt out or abbreviated, matches', () => {
    expect(
      bankOwnership({ holderName: 'DEEPTRICS SOFTWARE SOLUTIONS PRIVATE LIMITED', ...company }),
    ).toBe('MATCH');
    expect(
      bankOwnership({ holderName: 'DeepTrics Software Solutions Pvt. Ltd.', ...company }),
    ).toBe('MATCH');
  });

  it('a sole proprietor or an individual is paid in their own name: not checked', () => {
    expect(
      bankOwnership({
        holderName: 'Asha Rao',
        legalName: 'Asha Events',
        legalEntityType: 'Sole proprietorship',
      }),
    ).toBe('NOT_CHECKED');
    expect(
      bankOwnership({
        holderName: 'Asha Rao',
        legalName: 'Asha Rao',
        legalEntityType: 'Individual',
      }),
    ).toBe('NOT_CHECKED');
  });

  it('missing facts are not checked rather than guessed', () => {
    expect(bankOwnership({ holderName: 'X', legalName: null, legalEntityType: 'LLC' })).toBe(
      'NOT_CHECKED',
    );
    expect(bankOwnership({ holderName: null, ...company })).toBe('NOT_CHECKED');
  });

  it('works for a US LLC too', () => {
    expect(
      bankOwnership({
        holderName: 'Srinivasa Rao M',
        legalName: 'DeepTrics LLC',
        legalEntityType: 'LLC',
      }),
    ).toBe('MISMATCH');
    expect(
      bankOwnership({
        holderName: 'DEEPTRICS LLC',
        legalName: 'DeepTrics LLC',
        legalEntityType: 'LLC',
      }),
    ).toBe('MATCH');
  });
});

describe('manualPayoutLine (Razorpay Route off)', () => {
  it('a verified account in the business name: manual settlements are active', () => {
    const l = manualPayoutLine('VERIFIED', 'MATCH');
    expect(l.payoutsTone).toBe('good');
    expect(l.payouts).toMatch(/active/);
    expect(l.automatic).toMatch(/not enabled/);
  });

  it('a verified PERSONAL account on a company is never shown as ready', () => {
    const l = manualPayoutLine('VERIFIED', 'MISMATCH');
    expect(l.payoutsTone).toBe('bad');
    expect(l.bank).toMatch(/Ownership mismatch/);
    expect(l.organizerActionRequired).toBe(true);
  });

  it('an account being checked waits, with nothing asked of the organizer', () => {
    const l = manualPayoutLine('UNDER_REVIEW', 'NOT_CHECKED');
    expect(l.payoutsTone).toBe('waiting');
    expect(l.bank).toMatch(/Needs verification/);
    expect(l.organizerActionRequired).toBe(false);
  });

  it('no account or a rejected one asks the organizer to act', () => {
    expect(manualPayoutLine('NONE', 'NOT_CHECKED').organizerActionRequired).toBe(true);
    expect(manualPayoutLine('REJECTED', 'NOT_CHECKED').payoutsTone).toBe('bad');
  });

  it('never says payouts are inactive just because Route is off', () => {
    for (const bank of ['NONE', 'UNDER_REVIEW', 'VERIFIED', 'REJECTED'] as const) {
      for (const own of ['MATCH', 'MISMATCH', 'NOT_CHECKED'] as const) {
        expect(manualPayoutLine(bank, own).payouts).not.toMatch(/not active|not making payouts/i);
      }
    }
  });

  it('copy is ASCII only', () => {
    for (const bank of ['NONE', 'UNDER_REVIEW', 'VERIFIED', 'REJECTED'] as const) {
      const l = manualPayoutLine(bank, 'MISMATCH');
      expect(`${l.payouts}${l.bank}${l.automatic}`).toMatch(/^[\x20-\x7E]*$/);
    }
  });
});

describe('isManualRupeePayout', () => {
  it('is the Razorpay entry with the platform switch off, nothing else', () => {
    expect(isManualRupeePayout({ provider: 'RAZORPAY', stage: 'PLATFORM_PAYOUTS_OFF' })).toBe(true);
    expect(isManualRupeePayout({ provider: 'RAZORPAY', stage: 'ACTIVE' })).toBe(false);
    expect(isManualRupeePayout({ provider: 'STRIPE', stage: 'ACTIVE' })).toBe(false);
  });
});

describe('settlementStatusWords', () => {
  it('names the manual process stages', () => {
    expect(settlementStatusWords('PENDING')).toBe('Waiting to be paid');
    expect(settlementStatusWords('PAID')).toBe('Paid');
    expect(settlementStatusWords('FAILED')).toBe('Failed');
  });
});

describe('payout status while a changed legal identity waits for review', () => {
  // Imported here to keep this file's other tests independent of the summary view.
  it('every line reads on hold, never active', async () => {
    const { providerSummaryView } = await import('./payout-provider-summary');
    const view = providerSummaryView(
      {
        providers: [
          {
            provider: 'RAZORPAY',
            market: 'INR',
            stage: 'PLATFORM_PAYOUTS_OFF',
            accepting: 'NOT_GATED',
            payouts: 'PENDING',
            bank: 'VERIFIED',
            organizerActionRequired: false,
          },
        ],
        providerSummary: { level: 'WAITING', decidedBy: 'RAZORPAY' },
      },
      { inrOwnership: 'NOT_CHECKED', identityHold: 'PENDING_REVIEW' },
    );
    expect(view.heading).toMatch(/on hold/);
    expect(view.lines[0].payouts).toMatch(/On hold/);
    expect(JSON.stringify(view)).not.toMatch(/Manual settlements: active|Payouts are active/);
  });

  it('changes requested asks the organizer to correct their details', async () => {
    const { providerSummaryView } = await import('./payout-provider-summary');
    const view = providerSummaryView(
      {
        providers: [
          {
            provider: 'STRIPE',
            market: 'CARD',
            stage: 'ACTIVE',
            accepting: 'ACCEPTING',
            payouts: 'AVAILABLE',
            bank: null,
            organizerActionRequired: false,
          },
        ],
        providerSummary: { level: 'READY', decidedBy: 'STRIPE' },
      },
      { identityHold: 'CHANGES_REQUESTED' },
    );
    expect(view.heading).toMatch(/Correct your legal details/);
    expect(view.lines[0].payoutsTone).toBe('bad');
  });
});

describe('settlement waiting for the payment provider', () => {
  const waiting = {
    status: 'PENDING',
    currency: 'INR',
    funds: { proven: false, settledCount: 6, paymentCount: 15 },
  };
  it('says the provider has not paid yet, with how many payments are in', () => {
    expect(settlementStatusLabel(waiting)).toBe('Waiting for the payment provider');
    expect(settlementFundsNote(waiting)).toMatch(/^6 of 15 payments received/);
  });
  it('falls back to the plain status once the money is in, or once paid', () => {
    const proven = { ...waiting, funds: { ...waiting.funds, proven: true } };
    expect(settlementStatusLabel(proven)).toBe('Waiting to be paid');
    expect(settlementFundsNote(proven)).toBeNull();
    expect(settlementStatusLabel({ status: 'PAID', funds: null })).toBe('Paid');
    expect(settlementFundsNote({ status: 'PAID', currency: 'INR', funds: null })).toBeNull();
    expect(settlementStatusLabel({ status: 'PENDING' })).toBe('Waiting to be paid');
  });
});
