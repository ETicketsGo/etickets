import { describe, expect, it } from 'vitest';
import { ADMIN_CANCEL_CHOICES, actionsFor, effectNote, reasonOk } from './cancellation-costs';

describe('cancellation costs: what a row still allows', () => {
  it('UNDECIDED: decide, enter the fee while unknown, or waive', () => {
    expect(actionsFor({ status: 'UNDECIDED', costBearer: null, amountMinor: null })).toEqual([
      'decide',
      'enterFee',
      'waive',
    ]);
    expect(actionsFor({ status: 'UNDECIDED', costBearer: null, amountMinor: 236 })).toEqual([
      'decide',
      'waive',
    ]);
  });

  it('PENDING on the organizer: enter the fee or waive; on ETicketsGo: only enter it', () => {
    expect(actionsFor({ status: 'PENDING', costBearer: 'ORGANIZER', amountMinor: null })).toEqual([
      'enterFee',
      'waive',
    ]);
    expect(actionsFor({ status: 'PENDING', costBearer: 'PLATFORM', amountMinor: null })).toEqual([
      'enterFee',
    ]);
  });

  it('CHARGED and ABSORBED are settled: nothing more to do', () => {
    expect(actionsFor({ status: 'CHARGED', costBearer: 'ORGANIZER', amountMinor: 236 })).toEqual(
      [],
    );
    expect(actionsFor({ status: 'ABSORBED', costBearer: 'PLATFORM', amountMinor: 236 })).toEqual(
      [],
    );
    expect(actionsFor({ status: 'ABSORBED', costBearer: 'PLATFORM', amountMinor: null })).toEqual(
      [],
    );
  });

  it('says what each row means for the organizer', () => {
    expect(effectNote({ status: 'UNDECIDED', costBearer: null, amountMinor: null })).toMatch(
      /held/,
    );
    expect(effectNote({ status: 'ABSORBED', costBearer: 'PLATFORM', amountMinor: 236 })).toMatch(
      /Never charged/,
    );
    expect(effectNote({ status: 'PENDING', costBearer: 'PLATFORM', amountMinor: null })).toMatch(
      /ETicketsGo pays/,
    );
  });

  it('a reason of at least 10 characters', () => {
    expect(reasonOk('too short')).toBe(false);
    expect(reasonOk('   long enough now  ')).toBe(true);
  });

  it('the admin cancel offers exactly (b), (c), (d), never the organizer cancellation', () => {
    expect(ADMIN_CANCEL_CHOICES.map((c) => c.value)).toEqual([
      'ADMIN_ORGANIZER_FAULT',
      'ADMIN_PLATFORM_FAULT',
      'ADMIN_OTHER',
    ]);
  });
});
