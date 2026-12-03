import { describe, expect, it } from 'vitest';
import {
  ENDED_EVENT_MIN_DESCRIPTION_CHARS,
  endedEventIndexable,
  endedEventRobots,
  type EndedEventForIndexing,
} from './ended-event-indexing';

const LONG =
  'An evening of Carnatic violin and percussion in the old city, with a short talk on the ' +
  'ragas before each piece. Doors opened at six and the concert ran for two hours, followed ' +
  'by a question session with the artists in the courtyard.';

const good: EndedEventForIndexing = {
  ended: true,
  endedAt: '2026-11-01T18:30:00.000Z',
  title: 'Strings of the Deccan',
  description: LONG,
  venue: { name: 'Ravindra Bharathi', city: 'Hyderabad' },
};

describe('endedEventIndexable', () => {
  it('indexes an ended event with a real title, venue, city and description', () => {
    expect(LONG.length).toBeGreaterThanOrEqual(ENDED_EVENT_MIN_DESCRIPTION_CHARS);
    expect(endedEventIndexable(good)).toBe(true);
  });

  it.each<[string, Partial<EndedEventForIndexing>]>([
    ['it has not ended (the rule is for ended pages only)', { ended: false }],
    ['every date was cancelled (no date took place)', { endedAt: null }],
    ['the description is thin', { description: 'Live music. Be there!' }],
    ['the description is missing', { description: null }],
    [
      'the description is one character short',
      {
        description: 'x'.repeat(ENDED_EVENT_MIN_DESCRIPTION_CHARS - 1),
      },
    ],
    [
      'the description is padded with whitespace to look long',
      {
        description: `Live music.${' '.repeat(400)}Be there!`,
      },
    ],
    ['the title is empty', { title: '  ' }],
    ['the title is too short', { title: 'Hi' }],
    ['the venue is missing', { venue: null }],
    ['the venue has no city', { venue: { name: 'Hall', city: '' } }],
    ['the venue has no name', { venue: { name: null, city: 'Hyderabad' } }],
  ])('does not index when %s', (_label, patch) => {
    expect(endedEventIndexable({ ...good, ...patch })).toBe(false);
  });

  it('does not index a description that only repeats the title', () => {
    const title = 'T'.repeat(ENDED_EVENT_MIN_DESCRIPTION_CHARS);
    expect(endedEventIndexable({ ...good, title, description: ` ${title.toLowerCase()} ` })).toBe(
      false,
    );
  });

  it('accepts a description exactly at the threshold', () => {
    const description = 'y'.repeat(ENDED_EVENT_MIN_DESCRIPTION_CHARS);
    expect(endedEventIndexable({ ...good, description })).toBe(true);
  });
});

describe('endedEventRobots', () => {
  it('production, genuine content => index, follow', () => {
    expect(endedEventRobots(good, true)).toEqual({ index: true, follow: true });
  });

  it('production, thin page => noindex, follow (the page stays, its links are followed)', () => {
    expect(endedEventRobots({ ...good, description: 'Short.' }, true)).toEqual({
      index: false,
      follow: true,
    });
  });

  it('anywhere but production => noindex, nofollow, like every page there', () => {
    expect(endedEventRobots(good, false)).toEqual({ index: false, follow: false });
  });
});
