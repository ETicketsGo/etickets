import { describe, expect, it } from 'vitest';
import { confirmReady, countRows, verdictWords } from './test-event-tools';

describe('test-event tools', () => {
  it('opens the confirm button only for the exact name and a long enough reason', () => {
    expect(confirmReady('Demo Night', 'Demo Night', 'QA rehearsal listing', 10)).toBe(true);
    expect(confirmReady('  Demo Night ', 'Demo Night', 'QA rehearsal listing', 10)).toBe(true);
    expect(confirmReady('demo night', 'Demo Night', 'QA rehearsal listing', 10)).toBe(false);
    expect(confirmReady('Demo', 'Demo Night', 'QA rehearsal listing', 10)).toBe(false);
    expect(confirmReady('Demo Night', 'Demo Night', 'too short', 10)).toBe(false);
    expect(confirmReady('Demo Night', 'Demo Night', '          ', 10)).toBe(false);
  });

  it('lists every count, records before what is in flight, zero where missing', () => {
    const rows = countRows({ bookings: 2, openRefunds: 1 });
    expect(rows[0]).toMatchObject({ key: 'bookings', count: 2, kind: 'record' });
    expect(rows.find((r) => r.key === 'reviews')?.count).toBe(0);
    const refunds = rows.find((r) => r.key === 'openRefunds');
    expect(refunds).toMatchObject({
      count: 1,
      kind: 'in-flight',
      label: 'Refunds not finished (failed ones included)',
    });
    const kinds = rows.map((r) => r.kind);
    expect(kinds.indexOf('in-flight')).toBeGreaterThan(kinds.lastIndexOf('record'));
  });

  it('says the verdict in plain words', () => {
    expect(verdictWords('DELETABLE')).toMatch(/Can be deleted/);
    expect(verdictWords('ARCHIVE_ONLY')).toMatch(/Archive only/);
  });
});
