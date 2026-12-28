import { describe, expect, it } from 'vitest';
import {
  EVENT_PAGE_SIZES,
  EVENT_SORTS,
  EVENT_STATUS_TABS,
  parseEventSort,
  priceWords,
  soldWords,
} from './event-list';
import { draftFromLink, feeSourceWords, newWaiverHref } from './fee-policies';

const params = (href: string) => new URL(href, 'https://admin.example').searchParams;

describe('the ticket columns on the admin event lists', () => {
  it('says Free for a free event, whatever its ticket rows hold', () => {
    expect(
      priceWords({
        isFree: true,
        prices: [{ currency: 'USD', minMinor: 0, maxMinor: 0 }],
        capacity: 500,
        sold: 2,
      }),
    ).toBe('Free');
    expect(priceWords(undefined, true)).toBe('Free');
  });

  it('gives a range in the currency it sells in (India and the USA)', () => {
    const inr = priceWords({
      isFree: false,
      prices: [{ currency: 'INR', minMinor: 39_900, maxMinor: 89_900 }],
      capacity: 192,
      sold: 2,
    });
    expect(inr).toMatch(/399/);
    expect(inr).toMatch(/899/);
    expect(inr).toMatch(/₹|Rs|INR/);
    const usd = priceWords({
      isFree: false,
      prices: [{ currency: 'USD', minMinor: 1_500, maxMinor: 1_500 }],
      capacity: 120,
      sold: 0,
    });
    expect(usd).toMatch(/\$15/);
    expect(usd).not.toMatch(/ to /);
  });

  it('keeps currencies apart', () => {
    const both = priceWords({
      isFree: false,
      prices: [
        { currency: 'CAD', minMinor: 2_000, maxMinor: 2_000 },
        { currency: 'USD', minMinor: 1_500, maxMinor: 6_000 },
      ],
      capacity: 10,
      sold: 1,
    });
    expect(both.split(', ')).toHaveLength(2);
  });

  it('says when there is nothing to sell yet', () => {
    expect(priceWords({ isFree: false, prices: [], capacity: null, sold: null })).toBe(
      'No prices yet',
    );
    expect(soldWords({ isFree: false, prices: [], capacity: null, sold: null })).toBe(
      'No tickets yet',
    );
    expect(soldWords({ isFree: false, prices: [], capacity: 300, sold: 2 })).toBe('2 of 300 sold');
  });

  it('offers the statuses an operator works in, awaiting review first', () => {
    expect(EVENT_STATUS_TABS.map((t) => t.label)).toEqual([
      'Awaiting review',
      'All',
      'Published',
      'Draft',
      'Paused',
      'Cancelled',
      'Archived',
    ]);
  });
});

describe('the waiver link from an event or organizer page', () => {
  it('opens the ordinary new-policy drawer aimed at that target, as a waiver', () => {
    const href = newWaiverHref('EVENT', 'evt_123', 'usd');
    expect(href.startsWith('/admin/fee-policies?')).toBe(true);
    const draft = draftFromLink(params(href))!;
    expect(draft).toMatchObject({ scope: 'EVENT', targetId: 'evt_123', kind: 'WAIVE' });
    // Everything an approver needs is still asked for in the drawer: no reason is pre-filled.
    expect(draft.reason).toBe('');
    expect(params(href).get('currency')).toBe('USD');
  });

  it('works for an organizer too, and ignores a malformed link', () => {
    expect(draftFromLink(params(newWaiverHref('ORGANIZATION', 'org_9')))).toMatchObject({
      scope: 'ORGANIZATION',
      targetId: 'org_9',
    });
    expect(draftFromLink(params('/admin/fee-policies?new=PLATFORM&target=x'))).toBeNull();
    expect(draftFromLink(params('/admin/fee-policies?new=EVENT'))).toBeNull();
    expect(draftFromLink(params('/admin/fee-policies'))).toBeNull();
  });

  it('says whether the fee is inherited or set here', () => {
    expect(feeSourceWords('SCHEDULE', 'event')).toBe('Inherited from the platform fee schedule');
    expect(feeSourceWords('ORGANIZATION', 'event')).toBe("Inherited from the organizer's policy");
    expect(feeSourceWords('ORGANIZATION', 'organizer')).toBe('Set for this organizer');
    expect(feeSourceWords('EVENT', 'event')).toBe('Set for this event');
  });
});

describe('the event list order in the URL', () => {
  it('reads a known order and direction', () => {
    expect(parseEventSort('date:asc')).toEqual({ sort: 'date', dir: 'asc' });
    expect(parseEventSort('sold')).toEqual({ sort: 'sold' });
  });

  it('falls back to the default order for anything else, so a hand-edited link is not a 400', () => {
    expect(parseEventSort('')).toEqual({});
    expect(parseEventSort(undefined)).toEqual({});
    expect(parseEventSort('price:asc')).toEqual({});
    expect(parseEventSort('title:sideways')).toEqual({ sort: 'title' });
  });

  it('offers only orders the API accepts, each once', () => {
    const values = EVENT_SORTS.map((s) => s.value);
    expect(new Set(values).size).toBe(values.length);
    for (const v of values) expect(parseEventSort(v)).toHaveProperty('dir');
    expect(Math.max(...EVENT_PAGE_SIZES)).toBeLessThanOrEqual(100);
  });
});
