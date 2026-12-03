import { hasBookableShow } from './movies.service';

/**
 * The film page says nothing about tickets (no offers, no "showtimes and tickets") unless a
 * screening can really be booked. This is the API's answer to that question.
 */
describe('hasBookableShow', () => {
  const NOW = new Date('2026-12-03T12:00:00Z');
  const LATER = new Date('2026-12-05T18:00:00Z');
  const EARLIER = new Date('2026-12-01T18:00:00Z');
  const session = (
    patch: Partial<{ status: string; startsAt: Date; screenId: string | null }>,
  ) => ({
    status: 'SCHEDULED',
    startsAt: LATER,
    screenId: 'sc1',
    ...patch,
  });

  it('is true for a scheduled screening still to come, on a screen', () => {
    expect(hasBookableShow([{ sessions: [session({})] }], NOW)).toBe(true);
  });

  it.each([
    ['no listings at all', []],
    ['a listing with no sessions', [{ sessions: [] }]],
    ['only a cancelled screening', [{ sessions: [session({ status: 'CANCELLED' })] }]],
    ['only a paused screening', [{ sessions: [session({ status: 'PAUSED' })] }]],
    ['only a past screening', [{ sessions: [session({ startsAt: EARLIER })] }]],
    ['only a screening with no screen', [{ sessions: [session({ screenId: null })] }]],
  ])('is false with %s', (_label, events) => {
    expect(hasBookableShow(events, NOW)).toBe(false);
  });
});
