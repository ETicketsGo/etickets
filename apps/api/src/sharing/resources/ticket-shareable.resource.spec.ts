import { TicketShareableResource, type ShareableTicketRow } from './ticket-shareable.resource';

/*
  A shared ticket reads the time the ticket itself prints.

  The share page rendered `startsAt` in the viewer's device zone, because the share view carried
  no zone: a friend in Dubai opening a link to a Hyderabad show saw 18:30 for an 20:00 start.
  The view now states the zone, by the ticket's own rule (`showTimezone`): the venue first.
*/
const row = (over: Partial<ShareableTicketRow['eventSession']> = {}): ShareableTicketRow => ({
  id: 'tk1',
  organizationId: 'org1',
  status: 'ACTIVE',
  nonce: 'n',
  qrVersion: 1,
  eventSessionId: 's1',
  serial: 'S-1',
  seatLabel: null,
  holderName: null,
  booking: { userId: 'u1', reference: 'ETG-IN-2026-000001' },
  ticketType: { name: 'General' },
  eventSession: {
    startsAt: new Date('2026-10-01T14:30:00Z'),
    endsAt: new Date('2026-10-01T17:30:00Z'),
    screen: null,
    event: {
      title: 'Concert',
      experienceType: 'EVENT',
      venue: { name: 'Shilpakala Vedika', timezone: 'Asia/Kolkata' },
    },
    ...over,
  },
});

describe('TicketShareableResource.toShareView', () => {
  it("states the venue's zone for an ordinary event", () => {
    const view = new TicketShareableResource(row(), {} as never).toShareView();
    expect(view.timeZone).toBe('Asia/Kolkata');
  });

  it("prefers the venue's zone over a cinema left at the default (T2)", () => {
    const view = new TicketShareableResource(
      row({
        screen: {
          name: 'Audi 1',
          venue: { timezone: 'America/Boise', country: 'United States' },
          cinema: { name: 'Move Hall', timezone: 'Asia/Kolkata' },
        },
        event: {
          title: 'Film',
          experienceType: 'MOVIE',
          venue: { name: 'Mall', timezone: 'America/Boise', country: 'United States' },
        },
      }),
      {} as never,
    ).toShareView();
    expect(view.timeZone).toBe('America/Boise');
  });

  it("uses the cinema's zone for a screening when no venue has one", () => {
    const view = new TicketShareableResource(
      row({
        screen: { name: 'Audi 1', cinema: { name: 'PVR', timezone: 'America/Boise' } },
        event: { title: 'Film', experienceType: 'MOVIE', venue: { name: 'Mall', timezone: null } },
      }),
      {} as never,
    ).toShareView();
    expect(view.timeZone).toBe('America/Boise');
  });

  it('says nothing rather than inventing a zone when neither is known', () => {
    const view = new TicketShareableResource(
      row({ event: { title: 'Gig', experienceType: 'EVENT', venue: null } }),
      {} as never,
    ).toShareView();
    expect(view.timeZone).toBeNull();
  });
});

/*
  A cancelled show admits nobody, so a share link to its ticket must not hand out a gate QR -
  including a link made before the cancellation - and the ticket cannot be passed on.
*/
describe('TicketShareableResource on a cancelled show', () => {
  const signer = { sign: () => 'signed' } as never;
  const event = (over: Record<string, unknown> = {}) => ({
    title: 'Concert',
    experienceType: 'EVENT',
    venue: null,
    ...over,
  });

  it.each([
    ['the show was cancelled', { status: 'CANCELLED', event: event() }],
    ['the event was cancelled', { status: 'SCHEDULED', event: event({ status: 'CANCELLED' }) }],
    [
      'the cancelled event was later archived',
      { status: 'SCHEDULED', event: event({ status: 'ARCHIVED', cancelledAt: new Date() }) },
    ],
  ])('shows no QR and refuses transfer when %s', (_label, over) => {
    const resource = new TicketShareableResource(row(over), signer);
    expect(resource.canShowLiveQr('GUEST' as never)).toBe(false);
    expect(resource.liveQrToken()).toBeNull();
    expect(resource.canTransfer('TRANSFER' as never)).toBe(false);
    expect(resource.toShareView().status).toBe('CANCELLED');
  });

  it('still shows the QR for a show that goes ahead', () => {
    const resource = new TicketShareableResource(row({ status: 'SCHEDULED' }), signer);
    expect(resource.canShowLiveQr('GUEST' as never)).toBe(true);
    expect(resource.liveQrToken()).toBe('signed');
    expect(resource.toShareView().status).toBe('ACTIVE');
  });
});
