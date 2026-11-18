import {
  DEFAULT_GATE_GRACE_HOURS,
  gateGraceHours,
  gatePhase,
  gateWindow,
  MAX_GATE_GRACE_HOURS,
} from './gate-window';

const HOUR = 60 * 60 * 1000;
const NOW = new Date('2026-11-18T12:00:00.000Z');
const at = (h: number) => new Date(NOW.getTime() + h * HOUR);

/** Listed, by the same comparison the query makes. */
function listed(s: { startsAt: Date; endsAt: Date }, grace = DEFAULT_GATE_GRACE_HOURS) {
  const w = gateWindow(NOW, grace);
  const endOrStart = Math.max(s.endsAt.getTime(), s.startsAt.getTime());
  return s.startsAt <= w.startsBefore && endOrStart >= w.endsAfter.getTime();
}

describe('which shows the Check-in screen lists', () => {
  it('lists a show from 24 hours before it starts', () => {
    expect(listed({ startsAt: at(23.9), endsAt: at(26) })).toBe(true);
    expect(listed({ startsAt: at(24), endsAt: at(26) })).toBe(true);
    // The old window stopped at 18 hours: this one was missing the night before.
    expect(listed({ startsAt: at(20), endsAt: at(22) })).toBe(true);
  });

  it('does not list a show more than 24 hours away', () => {
    expect(listed({ startsAt: at(24.1), endsAt: at(27) })).toBe(false);
  });

  it('keeps a running show, and one that ended inside the grace period', () => {
    expect(listed({ startsAt: at(-3), endsAt: at(1) })).toBe(true);
    expect(listed({ startsAt: at(-9), endsAt: at(-5) })).toBe(true);
    expect(listed({ startsAt: at(-12), endsAt: at(-6.5) })).toBe(false);
  });

  it('keeps a long show for its whole run, which the old 6-hours-from-start rule dropped', () => {
    expect(listed({ startsAt: at(-10), endsAt: at(2) })).toBe(true);
  });

  it('honours a configured grace period, within limits', () => {
    expect(listed({ startsAt: at(-9), endsAt: at(-5) }, 2)).toBe(false);
    expect(gateGraceHours('2')).toBe(2);
    expect(gateGraceHours('0')).toBe(0);
    expect(gateGraceHours(undefined)).toBe(DEFAULT_GATE_GRACE_HOURS);
    expect(gateGraceHours('')).toBe(DEFAULT_GATE_GRACE_HOURS);
    expect(gateGraceHours('nonsense')).toBe(DEFAULT_GATE_GRACE_HOURS);
    expect(gateGraceHours('-3')).toBe(DEFAULT_GATE_GRACE_HOURS);
    expect(gateGraceHours('500')).toBe(MAX_GATE_GRACE_HOURS);
  });
});

describe('where a listed show stands', () => {
  it('says upcoming, on now or ended - listing is not opening the doors', () => {
    expect(gatePhase({ startsAt: at(20), endsAt: at(22) }, NOW)).toBe('UPCOMING');
    expect(gatePhase({ startsAt: at(-1), endsAt: at(1) }, NOW)).toBe('ON_NOW');
    expect(gatePhase({ startsAt: at(-4), endsAt: at(-1) }, NOW)).toBe('ENDED');
  });

  it('never reads "on now" for ever when the stored end is before the start', () => {
    expect(gatePhase({ startsAt: at(-2), endsAt: at(-5) }, NOW)).toBe('ENDED');
    expect(gatePhase({ startsAt: at(-2), endsAt: null }, NOW)).toBe('ENDED');
  });
});
