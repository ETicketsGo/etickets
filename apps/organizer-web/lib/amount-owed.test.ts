import { describe, expect, it } from 'vitest';
import { amountOwed, OWED_NOTE } from './amount-owed';

describe('amountOwed', () => {
  it('turns a negative payable into a positive amount the organizer owes', () => {
    expect(amountOwed(-317)).toEqual({ owes: true, amountMinor: 317 });
  });
  it('leaves a positive or zero payable as ready to pay out', () => {
    expect(amountOwed(5000)).toEqual({ owes: false, amountMinor: 5000 });
    expect(amountOwed(0)).toEqual({ owes: false, amountMinor: 0 });
  });
  it('explains it in plain words', () => {
    expect(OWED_NOTE).toBe(
      'Refunds and fees that came after your sales were paid. Taken from your next payout.',
    );
  });
});
