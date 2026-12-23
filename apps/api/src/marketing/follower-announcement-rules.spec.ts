import {
  ANNOUNCEMENTS_PER_WINDOW,
  ANNOUNCEMENT_QUIET_HOURS,
  announcementSendAt,
  followerPushEnabled,
  windowStart,
} from './follower-announcement-rules';

describe('follower push rules', () => {
  it('the switch is off unless it is exactly "true" (unset is the default)', () => {
    for (const raw of [undefined, null, '', 'false', 'TRUE', '1', 'yes', 'on', ' tru e']) {
      expect(followerPushEnabled(raw)).toBe(false);
    }
    expect(followerPushEnabled('true')).toBe(true);
    expect(followerPushEnabled(' true ')).toBe(true);
  });

  it('quiet hours are 21:00-09:00 at the venue, and limits are 2 per 7 days', () => {
    expect(ANNOUNCEMENT_QUIET_HOURS).toEqual({ start: '21:00', end: '09:00' });
    expect(ANNOUNCEMENTS_PER_WINDOW).toBe(2);
  });

  it.each([
    // [now (UTC), venue zone, expected send time (UTC)]
    ['2027-01-09T06:30:00Z', 'Asia/Kolkata', '2027-01-09T06:30:00Z'], // 12:00 IST: now
    ['2027-01-09T15:29:00Z', 'Asia/Kolkata', '2027-01-09T15:29:00Z'], // 20:59 IST: now
    ['2027-01-09T15:30:00Z', 'Asia/Kolkata', '2027-01-10T03:30:00Z'], // 21:00 IST: 09:00 next day
    ['2027-01-09T17:00:00Z', 'Asia/Kolkata', '2027-01-10T03:30:00Z'], // 22:30 IST
    ['2027-01-10T03:29:00Z', 'Asia/Kolkata', '2027-01-10T03:30:00Z'], // 08:59 IST: 09:00
    ['2027-01-10T03:30:00Z', 'Asia/Kolkata', '2027-01-10T03:30:00Z'], // 09:00 IST: now
    ['2027-01-10T03:00:00Z', 'America/New_York', '2027-01-10T14:00:00Z'], // 22:00 EST
    ['2027-07-10T02:00:00Z', 'America/Los_Angeles', '2027-07-10T02:00:00Z'], // 19:00 PDT: now
    ['2027-07-10T05:00:00Z', 'America/Los_Angeles', '2027-07-10T16:00:00Z'], // 22:00 PDT
  ])('confirmed at %s in %s goes out at %s', (now, zone, expected) => {
    expect(announcementSendAt(new Date(now), zone).toISOString()).toBe(
      new Date(expected).toISOString(),
    );
  });

  it('the rolling window starts exactly 7 days back', () => {
    const now = new Date('2027-01-09T06:30:00Z');
    expect(windowStart(now).toISOString()).toBe('2027-01-02T06:30:00.000Z');
  });
});
