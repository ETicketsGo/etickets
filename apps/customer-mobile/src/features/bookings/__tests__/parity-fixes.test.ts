import { nextBookingsPage, shouldPollTickets, TICKET_POLL_WINDOW_MS } from '../api';
import { refundWindow } from '../refunds';
import { isEventUnavailable, loginErrorMessage, BACK_OFFICE_SIGN_IN } from '@/services/errors';
import { AxiosError } from 'axios';

jest.mock('@/services/api-client', () => ({ apiClient: { get: jest.fn(), post: jest.fn() } }));

const axiosWith = (status: number, code: string) =>
  new AxiosError('x', 'ERR', undefined, undefined, {
    status,
    data: { code },
  } as never);

describe('shouldPollTickets', () => {
  it('polls a confirmed booking with no tickets, for a bounded time', () => {
    expect(shouldPollTickets(true, 0, 1000, 2000)).toBe(true);
    expect(shouldPollTickets(true, 0, 1000, 1000 + TICKET_POLL_WINDOW_MS)).toBe(false);
  });
  it('stops once a ticket exists, and never polls an unconfirmed booking', () => {
    expect(shouldPollTickets(true, 1, 1000, 2000)).toBe(false);
    expect(shouldPollTickets(false, 0, 1000, 2000)).toBe(false);
  });
});

describe('nextBookingsPage', () => {
  it('asks for the next page until the last', () => {
    expect(nextBookingsPage({ meta: { page: 1, totalPages: 3 } })).toBe(2);
    expect(nextBookingsPage({ meta: { page: 3, totalPages: 3 } })).toBeUndefined();
  });
});

describe('refund offer matches the web', () => {
  const base = { status: 'CONFIRMED', startsAt: '2099-01-01T00:00:00Z' };
  const now = Date.parse('2098-01-01T00:00:00Z');
  it('offers a refund when refundsEnabled is missing or null', () => {
    expect(refundWindow(base, now).kind).toBe('open');
    expect(refundWindow({ ...base, refundsEnabled: null }, now).kind).toBe('open');
  });
  it('does not offer it only when explicitly false', () => {
    expect(refundWindow({ ...base, refundsEnabled: false }, now).kind).toBe('not-offered');
  });
  it('needs an active ticket', () => {
    expect(refundWindow({ ...base, hasActiveTicket: false }, now).kind).toBe('not-applicable');
    expect(refundWindow({ ...base, hasActiveTicket: true }, now).kind).toBe('open');
  });
});

describe('error helpers', () => {
  it('knows an unavailable event', () => {
    expect(isEventUnavailable(axiosWith(404, 'NOT_FOUND'))).toBe(true);
    expect(isEventUnavailable(axiosWith(404, 'EVENT_NOT_PUBLISHED'))).toBe(true);
    expect(isEventUnavailable(axiosWith(500, 'INTERNAL'))).toBe(false);
  });
  it('shows the back-office message for MFA_REQUIRED', () => {
    expect(loginErrorMessage(axiosWith(403, 'MFA_REQUIRED'))).toBe(BACK_OFFICE_SIGN_IN);
  });
});
