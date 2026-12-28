import { describe, expect, it } from 'vitest';
import type { ShareResultRow } from '@eticketsgo/web-kit';
import {
  channelLabel,
  featuredLiveWindow,
  featuredStatusWords,
  groupShareRows,
  preferredDateIso,
} from './marketing';

const row = (over: Partial<ShareResultRow>): ShareResultRow => ({
  eventId: 'e1',
  eventTitle: 'Alpha',
  source: 'qr',
  currency: 'USD',
  bookings: 1,
  tickets: 1,
  ticketRevenueMinor: 100,
  ...over,
});

describe('share rows for the console', () => {
  it('names every channel and the untracked bucket', () => {
    expect(channelLabel('whatsapp')).toBe('WhatsApp');
    expect(channelLabel('qr')).toBe('QR code and poster');
    expect(channelLabel(null)).toMatch(/no tracked link/);
  });

  it('groups by event and orders channels, untracked last, currencies apart', () => {
    const groups = groupShareRows([
      row({ eventId: 'e2', eventTitle: 'Zed' }),
      row({ source: null }),
      row({ source: 'qr', currency: 'INR' }),
      row({ source: 'whatsapp' }),
      row({ source: 'qr', currency: 'USD' }),
    ]);
    expect(groups.map((g) => g.eventTitle)).toEqual(['Alpha', 'Zed']);
    expect(groups[0].rows.map((r) => `${r.source}/${r.currency}`)).toEqual([
      'whatsapp/USD',
      'qr/INR',
      'qr/USD',
      'null/USD',
    ]);
  });

  it('says where a request stands', () => {
    expect(featuredStatusWords({ status: 'PENDING' })).toBe('Waiting for review');
    expect(featuredStatusWords({ status: 'REJECTED' })).toBe('Not approved');
  });
});

describe('featured request helpers', () => {
  it('a preferred date is sent as that calendar date in UTC', () => {
    expect(preferredDateIso('2026-12-30', 'start')).toBe('2026-12-30T00:00:00.000Z');
    expect(preferredDateIso('2026-12-30', 'end')).toBe('2026-12-30T23:59:59.000Z');
    expect(preferredDateIso('', 'end')).toBeNull();
  });

  it('a spot ended early reads as ended, and is no longer live', () => {
    expect(featuredStatusWords({ status: 'APPROVED', endedAt: '2026-12-20T00:00:00Z' })).toBe(
      'Ended early',
    );
    expect(featuredStatusWords({ status: 'APPROVED' })).toBe('Approved');
    const now = new Date('2026-12-20T12:00:00Z');
    expect(
      featuredLiveWindow({ featuredFrom: 'a', featuredUntil: '2026-12-20T12:00:00Z' }, now),
    ).toBeNull();
    expect(
      featuredLiveWindow({ featuredFrom: 'a', featuredUntil: '2026-12-21T12:00:00Z' }, now),
    ).not.toBeNull();
  });
});
