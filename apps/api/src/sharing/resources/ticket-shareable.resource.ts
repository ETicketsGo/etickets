import {
  ResourceType,
  SharePermission,
  TicketStatus,
  showRefusesEntry,
} from '@eticketsgo/shared-types';
import { showTimezone } from '../../spaces/space-owner';
import type { QrService } from '../../tickets/qr.service';
import { currentHolderUserId } from '../../tickets/ticket-holder';
import type { ShareableResource, ShareView } from '../shareable-resource';

/** The shape the ticket resolver loads for a shareable ticket. */
export interface ShareableTicketRow {
  id: string;
  organizationId: string;
  status: string;
  nonce: string;
  qrVersion: number;
  eventSessionId: string;
  serial: string;
  seatLabel: string | null;
  holderName: string | null;
  booking: { userId: string | null; reference: string | null };
  /** Accepted TRANSFER invites, newest first (`ACCEPTED_TRANSFERS`). */
  invites?: { acceptedByUserId: string | null }[];
  ticketType: { name: string };
  eventSession: {
    startsAt: Date;
    endsAt: Date;
    /** Whether the show still stands. Optional only for older callers and fixtures. */
    status?: string | null;
    screen: {
      name: string;
      venue?: { timezone?: string | null; country?: string | null } | null;
      cinema: { name: string; timezone?: string | null; country?: string | null } | null;
    } | null;
    event: {
      title: string;
      experienceType: string;
      status?: string | null;
      cancelledAt?: Date | null;
      venue: { name: string; timezone?: string | null; country?: string | null } | null;
    };
  };
}

/**
 * Adapts a Ticket to the generic ShareableResource. Encodes the ticket-specific
 * sharing policy: only GUEST access exposes the live QR / allows check-in; VIEW is
 * read-only; TRANSFER hands over ownership (accepted via the attendee flow).
 */
export class TicketShareableResource implements ShareableResource {
  readonly resourceType = ResourceType.TICKET;
  constructor(
    private readonly row: ShareableTicketRow,
    private readonly qr: QrService,
  ) {}

  get id() {
    return this.row.id;
  }
  get organizationId() {
    return this.row.organizationId;
  }
  /*
    The CURRENT holder, not the buyer.

    This returned `booking.userId`, so a buyer who had transferred a ticket could still create a
    GUEST share for it — and a guest share renders the live QR, which after the transfer is the
    recipient's. Giving a ticket away and keeping a link that opens the gate is not giving it away.
  */
  get ownerUserId() {
    return currentHolderUserId(this.row);
  }
  get status() {
    return this.row.status;
  }
  get endsAt() {
    return this.row.eventSession.endsAt;
  }

  /*
    A ticket for a cancelled show (or a session of a cancelled event) is not live, whatever its
    own status says: it stays ACTIVE until the refund runs, but the gate refuses it. So no guest
    link shows its QR - including links made before the cancellation - and it cannot be
    transferred. Same rule as the gate (`showRefusesEntry`).
  */
  private showOff() {
    const { eventSession } = this.row;
    return showRefusesEntry({
      sessionStatus: eventSession.status,
      eventStatus: eventSession.event.status,
      eventCancelledAt: eventSession.event.cancelledAt,
    });
  }

  private isLive() {
    return this.row.status === TicketStatus.ACTIVE && !this.showOff();
  }

  canShowLiveQr(permission: SharePermission): boolean {
    // Guest access shows the single real QR (no second QR is ever minted).
    return permission === SharePermission.GUEST && this.isLive();
  }
  canCheckIn(permission: SharePermission): boolean {
    return permission === SharePermission.GUEST && this.isLive();
  }
  canTransfer(permission: SharePermission): boolean {
    return permission === SharePermission.TRANSFER && this.isLive();
  }
  canDownload(): boolean {
    return false;
  }

  liveQrToken(): string | null {
    if (!this.isLive()) return null;
    return this.qr.sign({
      ticketId: this.row.id,
      eventSessionId: this.row.eventSessionId,
      nonce: this.row.nonce,
      version: this.row.qrVersion,
    });
  }

  toShareView(): ShareView {
    const { event, screen } = this.row.eventSession;
    const isMovie = event.experienceType === 'MOVIE';
    return {
      resourceType: this.resourceType,
      title: event.title,
      subtitle: this.row.ticketType.name,
      // A cancelled show's ticket reads as cancelled on the shared page too.
      status:
        this.showOff() && this.row.status === TicketStatus.ACTIVE ? 'CANCELLED' : this.row.status,
      reference: this.row.booking.reference,
      ticketType: this.row.ticketType.name,
      attendeeName: this.row.holderName,
      seatLabel: this.row.seatLabel,
      venueName: event.venue?.name ?? null,
      screenName: isMovie ? (screen?.name ?? null) : null,
      cinemaName: isMovie ? (screen?.cinema?.name ?? null) : null,
      startsAt: this.row.eventSession.startsAt.toISOString(),
      endsAt: this.row.eventSession.endsAt.toISOString(),
      // The venue's clock, by the same rule (`showTimezone`) the ticket itself uses. The share
      // page printed the viewer's device time, found by the review.
      timeZone: showTimezone(screen, event.venue),
    };
  }
}
