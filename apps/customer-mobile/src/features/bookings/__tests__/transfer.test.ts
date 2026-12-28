import {
  activeLinkLine,
  canShare,
  SHARE_PERMISSIONS,
  gaveAway,
  isTransferable,
  LIVE_GRACE_MS,
  mayShowCode,
  passState,
  pendingShares,
  permissionLabel,
  receivedGroups,
  resolvedShareSchema,
  shareActivitySchema,
  shareCreatedSchema,
  shareMessage,
  shareTokenSchema,
  showHasEnded,
} from '../transfer';
import { ticketSchema } from '../schema';
import { resolveDeepLink, targetToHref } from '@/services/deep-links';

const NOW = Date.parse('2027-01-10T12:00:00Z');
const FUTURE = '2027-02-01T18:00:00Z';

function ticket(overrides: Record<string, unknown> = {}) {
  return {
    status: 'ACTIVE',
    startsAt: FUTURE,
    ownedByViewer: true,
    assignedToViewer: false,
    transferred: false,
    ...overrides,
  };
}

describe('which tickets can be transferred (the website and API rule)', () => {
  it('allows an active ticket the viewer holds, for a show that has not ended', () => {
    expect(isTransferable(ticket(), NOW)).toBe(true);
  });

  it('refuses a ticket that is not ACTIVE', () => {
    for (const status of ['CHECKED_IN', 'REFUNDED', 'CANCELLED', 'VOID', 'TRANSFERRED']) {
      expect(isTransferable(ticket({ status }), NOW)).toBe(false);
    }
  });

  it('refuses a ticket the viewer does not hold (an attendee, or the giver after a transfer)', () => {
    expect(isTransferable(ticket({ ownedByViewer: false, assignedToViewer: true }), NOW)).toBe(
      false,
    );
    expect(isTransferable(ticket({ ownedByViewer: false, transferred: true }), NOW)).toBe(false);
  });

  it('refuses a ticket already transferred, even to the person now holding it', () => {
    expect(isTransferable(ticket({ transferred: true }), NOW)).toBe(false);
  });

  it('stays open while the show runs and closes 3 hours after it starts', () => {
    const start = Date.parse(FUTURE);
    expect(isTransferable(ticket(), start + LIVE_GRACE_MS - 1)).toBe(true);
    expect(isTransferable(ticket(), start + LIVE_GRACE_MS)).toBe(false);
    expect(showHasEnded(FUTURE, start + LIVE_GRACE_MS)).toBe(true);
  });

  it('treats an older API without `ownedByViewer` as the holder, as the website does', () => {
    expect(isTransferable(ticket({ ownedByViewer: undefined }), NOW)).toBe(true);
  });
});

describe('a transferred ticket never shows its QR to the person who gave it away', () => {
  const given = ticket({ ownedByViewer: false, transferred: true, presentable: true });

  it('knows the giver from the holder and the assigned attendee', () => {
    expect(gaveAway(given)).toBe(true);
    expect(gaveAway(ticket({ transferred: true }))).toBe(false); // the new holder
    expect(
      gaveAway(ticket({ transferred: true, ownedByViewer: false, assignedToViewer: true })),
    ).toBe(false);
    expect(gaveAway(ticket())).toBe(false);
  });

  it('draws no code for the giver once the wallet says transferred, even if marked presentable', () => {
    // A copy saved BEFORE the recipient accepted still says transferred: false and shows the
    // old QR; that QR was rotated on the server at acceptance, so the gate refuses it.
    expect(mayShowCode(given)).toBe(false);
    expect(passState(given)).toEqual({ label: 'Transferred', tone: 'neutral', showCode: false });
  });

  it('draws no code when the server withheld the credential', () => {
    expect(mayShowCode(ticket({ presentable: false }))).toBe(false);
  });

  it('draws the code for the new holder and for an ordinary active ticket', () => {
    expect(mayShowCode(ticket({ transferred: true, presentable: true }))).toBe(true);
    expect(mayShowCode(ticket({ presentable: true }))).toBe(true);
    expect(passState(ticket()).label).toBe('Valid');
  });

  it('draws no code for a used or refunded ticket', () => {
    expect(mayShowCode(ticket({ status: 'CHECKED_IN' }))).toBe(false);
    expect(mayShowCode(ticket({ status: 'REFUNDED' }))).toBe(false);
  });
});

describe('Share (view only) beside Transfer', () => {
  it('is offered to the holder, never to somebody who gave the ticket away', () => {
    expect(canShare(ticket())).toBe(true);
    expect(canShare(ticket({ status: 'CHECKED_IN' }))).toBe(true);
    expect(canShare(ticket({ ownedByViewer: false, transferred: true }))).toBe(false);
    expect(canShare(ticket({ ownedByViewer: false, assignedToViewer: true }))).toBe(false);
  });

  it('uses the website words for each kind of link, and no guest access', () => {
    expect(Object.keys(SHARE_PERMISSIONS)).toEqual(['VIEW', 'TRANSFER']);
    expect(SHARE_PERMISSIONS.VIEW.note).toBe(
      'View-only - no QR and no check-in. Revoke it anytime.',
    );
  });
});

describe('the wallet contract', () => {
  const base = {
    id: 't1',
    serial: 'S1',
    status: 'ACTIVE',
    holderName: null,
    ticketType: 'GA',
    event: { title: 'Show', slug: 'show' },
    startsAt: FUTURE,
    qrToken: null,
    qrDataUrl: null,
    bookingId: 'b1',
    bookingRef: 'R1',
    experienceType: 'EVENT',
    seatLabel: null,
    venueName: null,
    screenName: null,
    cinemaName: null,
    assignmentStatus: 'ACCEPTED',
    attendeeName: null,
    ownedByViewer: false,
    assignedToViewer: false,
  };

  it('reads `transferred` and still parses an API that does not send it', () => {
    expect(ticketSchema.parse({ ...base, transferred: true }).transferred).toBe(true);
    expect(ticketSchema.parse(base).transferred).toBeUndefined();
  });
});

describe('the transfer link (the website Share dialog on Transfer ownership)', () => {
  it('parses what POST /tickets/:id/share returns', () => {
    const created = shareCreatedSchema.parse({
      id: 'sh1',
      token: 'tok',
      shareUrl: 'https://qa.eticketsgo.com/share/abc',
      qrDataUrl: 'data:image/png;base64,AAA',
      permission: 'TRANSFER',
      expiresAt: FUTURE,
      maxOpens: null,
    });
    expect(created.shareUrl).toContain('/share/');
  });

  it('lists only the links still waiting, with the website wording', () => {
    const activity = shareActivitySchema.parse({
      ticketId: 't1',
      shares: [
        { id: 'a', permission: 'TRANSFER', status: 'PENDING', openCount: 1, expiresAt: FUTURE },
        { id: 'b', permission: 'TRANSFER', status: 'REVOKED', openCount: 0, expiresAt: FUTURE },
        { id: 'c', permission: 'GUEST', status: 'PENDING', openCount: 2, expiresAt: FUTURE },
      ],
    });
    const waiting = pendingShares(activity.shares);
    expect(waiting.map((s) => s.id)).toEqual(['a', 'c']);
    expect(activeLinkLine(waiting[0])).toBe('Transfer ownership - 1 open');
    expect(activeLinkLine(waiting[1])).toBe('Guest access - 2 opens');
    expect(permissionLabel('SOMETHING_NEW')).toBe('SOMETHING_NEW');
  });

  it('sends the website message with the link', () => {
    expect(shareMessage('Hamlet', 'https://x/share/abc')).toBe(
      "Here's your ticket for Hamlet: https://x/share/abc",
    );
  });

  it('parses the recipient view of a link', () => {
    const view = resolvedShareSchema.parse({
      permission: 'TRANSFER',
      resource: { resourceType: 'TICKET', title: 'Hamlet', startsAt: FUTURE, seatLabel: 'A1' },
      qrDataUrl: null,
      canCheckIn: false,
      canTransfer: true,
      canDownload: false,
      expiresAt: FUTURE,
      remainingOpens: null,
    });
    expect(view.canTransfer).toBe(true);
    expect(view.qrDataUrl).toBeNull();
  });
});

describe('share links into the app', () => {
  const token = 'q1w2e3r4t5y6u7i8o9p0a1s2d3f4g5h6';

  it('accepts only a token the API could have minted', () => {
    expect(shareTokenSchema.safeParse(token).success).toBe(true);
    expect(shareTokenSchema.safeParse('short').success).toBe(false);
    expect(shareTokenSchema.safeParse('../../etc/passwd-aaaaaaaaaaaaaaaa').success).toBe(false);
  });

  it('opens the recipient screen signed out, and refuses a malformed link', () => {
    const ok = resolveDeepLink(`etickets://share/${token}`);
    expect(ok).toEqual({ status: 'ok', target: { kind: 'share', token }, requiresAuth: false });
    if (ok.status === 'ok') {
      expect(targetToHref(ok.target)).toEqual({
        pathname: '/share/[token]',
        params: { token },
      });
    }
    expect(resolveDeepLink('etickets://share/bad!token').status).toBe('unknown');
    expect(resolveDeepLink(`etickets://share/${token}/extra`).status).toBe('unknown');
  });
});

describe("the recipient's wallet", () => {
  const t = (id: string, bookingId: string, extra: Record<string, unknown> = {}) => ({
    id,
    bookingId,
    startsAt: FUTURE,
    timezone: 'Asia/Kolkata',
    event: { title: `Event ${bookingId}` },
    ownedByViewer: true,
    assignedToViewer: false,
    ...extra,
  });

  it("groups tickets from somebody else's booking that this person now holds", () => {
    const groups = receivedGroups(
      [t('1', 'own'), t('2', 'gift'), t('3', 'gift'), t('4', 'given', { ownedByViewer: false })],
      new Set(['own']),
      true,
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ bookingId: 'gift', title: 'Event gift' });
    expect(groups[0].tickets.map((x) => x.id)).toEqual(['2', '3']);
  });

  it('reports nothing until every booking page is loaded', () => {
    expect(receivedGroups([t('2', 'gift')], new Set(), false)).toEqual([]);
  });
});
