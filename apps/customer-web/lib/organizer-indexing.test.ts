import { describe, expect, it } from 'vitest';
import {
  ORGANIZER_MIN_DESCRIPTION_CHARS,
  organizerIndexable,
  organizerRobots,
  publicProfileGone,
  type OrganizerForIndexing,
} from './organizer-indexing';

const DESCRIPTION = 'We run small live music nights and comedy shows in Hyderabad and Vijayawada.';

const established: OrganizerForIndexing = {
  name: 'Good Gigs',
  description: DESCRIPTION,
  logoUrl: null,
  approved: true,
  publishedEventCount: 6,
  events: [],
};

describe('organizerIndexable', () => {
  it('indexes an approved organizer with a description and past events, nothing upcoming', () => {
    expect(DESCRIPTION.length).toBeGreaterThanOrEqual(ORGANIZER_MIN_DESCRIPTION_CHARS);
    expect(organizerIndexable(established)).toBe(true);
  });

  it('accepts a logo in place of a description', () => {
    expect(
      organizerIndexable({ ...established, description: null, logoUrl: '/public/o/logo?v=1' }),
    ).toBe(true);
  });

  it.each<[string, Partial<OrganizerForIndexing>]>([
    ['not approved (pending, rejected or suspended)', { approved: false }],
    ['the API did not say it is approved', { approved: undefined }],
    ['it has no name', { name: ' ' }],
    ['it has a one-letter name', { name: 'X' }],
    ['it has neither a real description nor a logo', { description: 'Events', logoUrl: null }],
    ['it has never published an event', { publishedEventCount: 0 }],
  ])('does not index when %s', (_label, patch) => {
    expect(organizerIndexable({ ...established, ...patch })).toBe(false);
  });

  it('falls back to the listed events on an API without the count', () => {
    const older = { ...established, publishedEventCount: undefined };
    expect(organizerIndexable({ ...older, events: [] })).toBe(false);
    expect(organizerIndexable({ ...older, events: [{}] })).toBe(true);
  });
});

describe('organizerRobots', () => {
  it('production: index, follow for an established profile; noindex, follow otherwise', () => {
    expect(organizerRobots(established, true)).toEqual({ index: true, follow: true });
    expect(organizerRobots({ ...established, approved: false }, true)).toEqual({
      index: false,
      follow: true,
    });
  });

  it('anywhere else: noindex, nofollow', () => {
    expect(organizerRobots(established, false)).toEqual({ index: false, follow: false });
  });
});

/*
  Owner rule (2026-12): a suspended organizer's page must not stay publicly reachable. The API
  answers 404 for it now; an API from before that rule served it with `approved: false`. Either
  way the page is a 404. A network failure or a 500 is never a 404.
*/
describe('publicProfileGone', () => {
  it('is gone when the API says not found (suspended, pending, rejected or unknown)', () => {
    expect(publicProfileGone({ kind: 'not-found' })).toBe(true);
  });

  it('is gone when an older API serves a profile that is not approved', () => {
    expect(publicProfileGone({ kind: 'ok', data: { approved: false } })).toBe(true);
  });

  it('is not gone for an approved profile, or one from an API that does not say', () => {
    expect(publicProfileGone({ kind: 'ok', data: { approved: true } })).toBe(false);
    expect(publicProfileGone({ kind: 'ok', data: {} })).toBe(false);
  });

  it('is not gone when the API failed: the page renders and the browser tries again', () => {
    expect(publicProfileGone({ kind: 'error' })).toBe(false);
  });
});
