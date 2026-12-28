import { ORGANIZER_ID as DEEP_LINK_ID } from '@/services/deep-links';
import { apiAssetUrl } from '@/features/events/event-image';
import {
  ORGANIZER_ID,
  followerCountText,
  liveEventsText,
  organizerProfileSchema,
  socialLinks,
} from '../schema';

describe('organizer profile', () => {
  it('parses the bare minimum (an organizer who filled in nothing)', () => {
    const o = organizerProfileSchema.parse({ id: 'o1', name: 'Showcase' });
    expect(o.events).toEqual([]);
    expect(o.followerCount).toBeUndefined();
  });

  it("keeps the website's fields", () => {
    const o = organizerProfileSchema.parse({
      id: 'o1',
      name: 'Showcase',
      verified: true,
      memberSince: '2026-11-17T16:56:45.273Z',
      eventCount: 21,
      followerCount: 3,
      description: 'Hello',
      logoUrl: '/uploads/logo.png',
    });
    expect(o).toMatchObject({ verified: true, eventCount: 21, followerCount: 3 });
  });

  it('turns API paths into URLs and leaves absolute ones alone', () => {
    expect(apiAssetUrl('/media/x.png', 'https://api.test/api/')).toBe(
      'https://api.test/api/media/x.png',
    );
    expect(apiAssetUrl('https://cdn.test/x.png', 'https://api.test/api')).toBe(
      'https://cdn.test/x.png',
    );
    expect(apiAssetUrl(null, 'https://api.test/api')).toBeNull();
  });

  it('offers only web links, never a javascript: one', () => {
    expect(
      socialLinks({
        website: 'https://a.test',
        twitterUrl: 'javascript:alert(1)',
        instagramUrl: null,
        facebookUrl: 'http://fb.test/x',
      }).map((l) => l.label),
    ).toEqual(['Website', 'Facebook']);
  });

  it('words the counts as the website does', () => {
    expect(liveEventsText(1)).toBe('1 live event');
    expect(liveEventsText(21)).toBe('21 live events');
    expect(liveEventsText(undefined)).toBe('0 live events');
    expect(followerCountText(1)).toBe('1 follower');
    expect(followerCountText(0)).toBe('0 followers');
  });
});

describe('organizer id pattern', () => {
  it('is the one constant the deep link and the screen share', () => {
    expect(ORGANIZER_ID).toBe(DEEP_LINK_ID);
    expect(ORGANIZER_ID.test('cm1abc234xyz')).toBe(true);
    expect(ORGANIZER_ID.test('../etc')).toBe(false);
    expect(ORGANIZER_ID.test('')).toBe(false);
  });
});
