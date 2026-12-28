import React from 'react';
import { render, screen } from '@testing-library/react-native';
import { z } from 'zod';
import { bookingDetailSchema, bookingSchema, cancelledShow, ticketSchema } from '../schema';
import { canShare, isTransferable, mayShowCode, passState } from '../transfer';
import { TicketQr } from '../ticket-qr';
import type { CachedTicket } from '@/services/ticket-cache';

/*
  A cancelled show (or a cancelled event) on the app.

  The booking stays CONFIRMED and its tickets ACTIVE until the organizer runs the refund, so the
  pass showed a valid code. The API now sends `showCancellation` (and no code). The app must
  hide the code, say the show was cancelled, show the refund state apart - and, against the
  PROD API that does not send the field yet, behave exactly as before.
*/

jest.mock('expo-brightness', () => ({
  getBrightnessAsync: jest.fn().mockResolvedValue(0.5),
  setBrightnessAsync: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn(),
  setItem: jest.fn(),
  removeItem: jest.fn(),
}));

const PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const ticket = (overrides: Record<string, unknown> = {}) => ({
  id: 't1',
  serial: 'ETG-1',
  status: 'ACTIVE',
  holderName: null,
  ticketType: 'Normal',
  event: { title: 'Show', slug: 'show' },
  startsAt: '2099-10-01T14:00:00.000Z',
  qrToken: 'signed',
  qrDataUrl: PNG,
  bookingId: 'b1',
  bookingRef: 'ETG-IN-2026-1',
  experienceType: 'EVENT',
  seatLabel: 'A1',
  venueName: null,
  screenName: null,
  cinemaName: null,
  assignmentStatus: 'UNASSIGNED',
  attendeeName: null,
  ownedByViewer: true,
  assignedToViewer: false,
  ...overrides,
});

const listRow = (overrides: Record<string, unknown> = {}) => ({
  id: 'b1',
  eventId: 'e1',
  eventSessionId: 's1',
  reference: 'ETG-IN-2026-1',
  buyerName: 'Riya',
  buyerEmail: 'r@e.test',
  status: 'CONFIRMED',
  currency: 'INR',
  subtotalMinor: 100,
  bookingFeeMinor: 0,
  paymentFeeMinor: 0,
  discountMinor: 0,
  customerFeeMinor: 0,
  totalMinor: 100,
  holdExpiresAt: null,
  confirmedAt: null,
  cancelledAt: null,
  createdAt: '2026-10-01T00:00:00.000Z',
  event: { title: 'Show', slug: 'show' },
  eventSession: { startsAt: '2099-10-01T14:00:00.000Z' },
  _count: { tickets: 1 },
  ...overrides,
});

describe('the contract: optional, never fatal', () => {
  it('an older API without the field parses, and nothing reads as cancelled', () => {
    const parsedTicket = ticketSchema.parse(ticket());
    const parsedRow = bookingSchema.parse(listRow());
    expect(cancelledShow(parsedTicket)).toBeNull();
    expect(cancelledShow(parsedRow)).toBeNull();
    // Exactly today's behaviour: an ACTIVE ticket shows its code and can be passed on.
    expect(mayShowCode(parsedTicket)).toBe(true);
    expect(passState(parsedTicket).showCode).toBe(true);
    expect(isTransferable(parsedTicket)).toBe(true);
  });

  it('a malformed value from the server does not empty the wallet', () => {
    const wallet = z
      .array(ticketSchema)
      .safeParse([ticket(), ticket({ id: 't2', showCancellation: 'yes' })]);
    expect(wallet.success).toBe(true);
    if (wallet.success) expect(wallet.data[1].showCancellation).toBeNull();
  });

  it('the booking detail carries the scope and the refund state', () => {
    const detail = bookingDetailSchema.parse({
      ...listRow(),
      tickets: [{ id: 't1', status: 'ACTIVE' }],
      event: { title: 'Show', slug: 'show' },
      showCancellation: { scope: 'SHOW', refund: 'REQUESTED' },
    });
    expect(detail.showCancellation).toEqual({ scope: 'SHOW', refund: 'REQUESTED' });
  });
});

describe('a cancelled show', () => {
  const cancelled = ticketSchema.parse(
    ticket({ showCancellation: { scope: 'SHOW' }, qrToken: null, qrDataUrl: null }),
  );

  it('shows no code, reads "Show cancelled", and cannot be passed on', () => {
    expect(mayShowCode(cancelled)).toBe(false);
    expect(passState(cancelled)).toEqual({
      label: 'Show cancelled',
      tone: 'error',
      showCode: false,
    });
    expect(isTransferable(cancelled)).toBe(false);
    expect(canShare(cancelled)).toBe(false);
  });

  it('hides a code cached on the phone before the cancellation was known', () => {
    // The offline wallet keeps the image; the flag alone must be enough.
    const cached = { ...ticket({ showCancellation: { scope: 'EVENT' } }), presentable: true };
    expect(mayShowCode(cached)).toBe(false);
  });

  it('says what was cancelled and, apart, where the refund stands', () => {
    expect(cancelledShow({ showCancellation: { scope: 'SHOW', refund: 'REQUESTED' } })).toEqual({
      title: 'Show cancelled',
      noEntry: expect.stringContaining('This ticket cannot be used'),
      refund: 'Refund: Requested, waiting for the organizer',
    });
    expect(cancelledShow({ showCancellation: { scope: 'EVENT', refund: 'REFUNDED' } })).toEqual(
      expect.objectContaining({ title: 'Event cancelled', refund: 'Refund: Refunded' }),
    );
    // A ticket carries no money: no refund line.
    expect(cancelledShow({ showCancellation: { scope: 'SHOW' } })?.refund).toBeNull();
    // A refund state this build does not know is left out rather than shown raw.
    expect(
      cancelledShow({ showCancellation: { scope: 'SHOW', refund: 'SOMETHING_NEW' } })?.refund,
    ).toBeNull();
  });

  it('TicketQr draws the cancellation, never the code, even with an image in hand', async () => {
    await render(
      <TicketQr
        ticket={
          { ...ticket({ showCancellation: { scope: 'SHOW' } }), presentable: true } as CachedTicket
        }
      />,
    );
    expect(screen.getByText('Show cancelled')).toBeTruthy();
    expect(screen.queryByLabelText(/Entry code/)).toBeNull();
  });

  it('TicketQr without the field (older API) still draws the code', async () => {
    await render(<TicketQr ticket={{ ...ticket(), presentable: true } as CachedTicket} />);
    expect(screen.getByLabelText(/Entry code for Normal, seat A1/)).toBeTruthy();
  });
});
