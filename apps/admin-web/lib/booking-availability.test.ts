import { describe, expect, it } from 'vitest';
import { bookingAvailability, type AvailabilityInput } from './booking-availability';

const now = new Date('2026-12-07T12:00:00Z');
const future = {
  startsAt: '2026-12-20T13:00:00Z',
  endsAt: '2026-12-20T16:00:00Z',
  status: 'SCHEDULED',
};
const past = {
  startsAt: '2026-12-01T13:00:00Z',
  endsAt: '2026-12-01T16:00:00Z',
  status: 'SCHEDULED',
};
const base: AvailabilityInput = {
  status: 'PUBLISHED',
  sessions: [future],
  setupComplete: true,
  now,
};

describe('bookingAvailability', () => {
  it('is open only for a published event with a show ahead and a complete setup', () => {
    const a = bookingAvailability(base);
    expect(a.open).toBe(true);
    expect(a.headline).toBe('On sale. A buyer can book now.');
  });

  /*
    The defect: setup complete was printed as "A buyer can complete a purchase." whatever the
    status. A complete setup must never open a closed event.
  */
  it.each([
    ['CANCELLED', 'Not on sale. The event is cancelled.'],
    ['PAUSED', 'Not on sale. Sales are paused.'],
    ['UNDER_REVIEW', 'Not on sale. Waiting for review.'],
    ['COMPLETED', 'Not on sale. The event is over.'],
    ['ARCHIVED', 'Not on sale. The event is archived.'],
    ['DRAFT', 'Not on sale. Still a draft.'],
    ['SOLD_OUT', 'Not on sale. Sold out.'],
  ])('a %s event is not on sale even with setup complete', (status, headline) => {
    const a = bookingAvailability({ ...base, status });
    expect(a.open).toBe(false);
    expect(a.headline).toBe(headline);
    expect(a.tone).not.toBe('success');
  });

  it('says a rejected draft was not approved', () => {
    const a = bookingAvailability({ ...base, status: 'DRAFT', lastDecision: 'REJECTED' });
    expect(a.headline).toBe('Not on sale. Not approved.');
    expect(a.detail).toMatch(/back with the organizer/i);
  });

  it('says who paused it', () => {
    expect(bookingAvailability({ ...base, status: 'PAUSED', pausedByAdmin: true }).detail).toMatch(
      /platform team/,
    );
    expect(bookingAvailability({ ...base, status: 'PAUSED' }).detail).toMatch(/organizer/);
  });

  it('a published event whose every show has ended is not on sale', () => {
    const a = bookingAvailability({ ...base, sessions: [past] });
    expect(a.open).toBe(false);
    expect(a.headline).toBe('Not on sale. Every show has ended.');
  });

  it('a cancelled show does not keep an ended event open, and one show ahead does', () => {
    expect(
      bookingAvailability({ ...base, sessions: [past, { ...future, status: 'CANCELLED' }] }).open,
    ).toBe(false);
    expect(bookingAvailability({ ...base, sessions: [past, future] }).open).toBe(true);
  });

  it('a published event with an incomplete setup is on sale but refused at checkout', () => {
    const a = bookingAvailability({ ...base, setupComplete: false });
    expect(a.open).toBe(false);
    expect(a.tone).toBe('error');
    expect(a.headline).toMatch(/refused at checkout/);
  });

  it('never says "Ready to sell"', () => {
    for (const status of [
      'DRAFT',
      'UNDER_REVIEW',
      'PUBLISHED',
      'PAUSED',
      'CANCELLED',
      'COMPLETED',
    ]) {
      const a = bookingAvailability({ ...base, status });
      expect(`${a.headline} ${a.detail ?? ''}`).not.toMatch(/ready to sell/i);
    }
  });
});
