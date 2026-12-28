import { pushTapUrl } from '../push-tap';
import { clearVisitSources, pushVisit, rememberVisitSource, visitSourceFor } from '../visit-source';

describe('visit source: a booking after a follower push tap is tagged push', () => {
  beforeEach(() => clearVisitSources());

  const tap = {
    type: 'ORGANIZER_ANNOUNCEMENT',
    eventId: 'cmevent123456',
    eventSlug: 'hyderabad-jazz-night',
    path: 'event/hyderabad-jazz-night',
    source: 'push',
    announcementId: 'cmann123456',
  };

  it('opens the event page and remembers push for that event only', () => {
    expect(pushTapUrl(tap)).toBe('etickets://event/hyderabad-jazz-night');
    const visit = pushVisit(tap);
    expect(visit).toEqual({ slug: 'hyderabad-jazz-night', source: 'push' });
    rememberVisitSource(visit!.slug, visit!.source);
    expect(visitSourceFor('hyderabad-jazz-night')).toBe('push');
    expect(visitSourceFor('another-event')).toBeUndefined();
  });

  it('ignores a push that is not tagged, or tagged with something off the allow-list', () => {
    expect(pushVisit({ ...tap, source: undefined })).toBeNull();
    expect(pushVisit({ ...tap, source: 'tiktok' })).toBeNull();
    expect(pushVisit({ ...tap, eventSlug: '../x' })).toBeNull();
    expect(pushVisit(null)).toBeNull();
    rememberVisitSource('hyderabad-jazz-night', 'evil');
    expect(visitSourceFor('hyderabad-jazz-night')).toBeUndefined();
  });

  it('forgets after a few hours', () => {
    const t0 = 1_000_000;
    rememberVisitSource('hyderabad-jazz-night', 'push', t0);
    expect(visitSourceFor('hyderabad-jazz-night', t0 + 5 * 3600_000)).toBe('push');
    expect(visitSourceFor('hyderabad-jazz-night', t0 + 7 * 3600_000)).toBeUndefined();
  });
});
