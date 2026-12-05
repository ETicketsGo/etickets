import { describe, expect, it } from 'vitest';
import { refundRequestSchema } from './booking';
import { assignAttendeeSchema } from './attendee';
import { submitFeedbackSchema } from './feedback';

/*
  Every list and map a client can send has an upper bound, so no single field can carry an
  unbounded number of items into validation (see apps/api/src/common/request-limits.ts).
*/
const issuesAt = (
  r: { success: boolean; error?: { issues: { path: (string | number)[] }[] } },
  key: string,
) => (r.success ? [] : r.error!.issues.filter((i) => i.path[0] === key));

describe('input bounds on public schemas', () => {
  it('a refund names at most 200 tickets', () => {
    const base = { bookingId: 'cjld2cjxh0000qzrmn831i7rn', reason: 'Cannot attend' };
    const ok = refundRequestSchema.safeParse({
      ...base,
      ticketIds: new Array(200).fill(base.bookingId),
    });
    expect(ok.success).toBe(true);
    const tooMany = refundRequestSchema.safeParse({
      ...base,
      ticketIds: new Array(201).fill(base.bookingId),
    });
    expect(issuesAt(tooMany, 'ticketIds').length).toBeGreaterThan(0);
  });

  it('attendee custom fields: at most 50 entries', () => {
    const fields = (n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${i}`, 'v']));
    const base = { name: 'Ada', email: 'ada@example.com' };
    expect(
      issuesAt(
        assignAttendeeSchema.safeParse({ ...base, customFields: fields(50) }),
        'customFields',
      ),
    ).toEqual([]);
    expect(
      issuesAt(
        assignAttendeeSchema.safeParse({ ...base, customFields: fields(51) }),
        'customFields',
      ).length,
    ).toBeGreaterThan(0);
  });

  it('feedback metadata is a small flat map, never a free-form tree', () => {
    const at = (metadata: unknown) =>
      issuesAt(submitFeedbackSchema.safeParse({ metadata }), 'metadata');
    expect(at({ page: '/checkout', step: 2, retry: false, ref: null })).toEqual([]);
    expect(at({ nested: { deep: { tree: 1 } } }).length).toBeGreaterThan(0);
    expect(at({ list: [1, 2, 3] }).length).toBeGreaterThan(0);
    expect(
      at(Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`k${i}`, i]))).length,
    ).toBeGreaterThan(0);
  });
});
