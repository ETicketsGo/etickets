import { describe, expect, it } from 'vitest';
import type { ShareResultRow } from '@eticketsgo/web-kit';
import { channelLabel, featuredStatusWords, groupShareRows } from './marketing';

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
