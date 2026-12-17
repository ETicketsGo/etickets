import { HttpStatus, Injectable } from '@nestjs/common';
import {
  walletPassEligible,
  walletProviderCanIssue,
  type WalletPassProjection,
  type WalletProvider,
} from '@eticketsgo/shared-types';
import { TicketsService } from '../tickets/tickets.service';
import { GuestBookingService } from '../bookings/guest-booking.service';
import { AuditService } from '../audit/audit.service';
import { AppException, ErrorCodes } from '../common/errors';
import type { RequestUser } from '../common/decorators';
import { WalletConfigService } from './wallet-config.service';
import { AppleWalletAdapter } from './provider/apple-wallet.adapter';
import { GoogleWalletAdapter } from './provider/google-wallet.adapter';

/** The slice of the decorated ticket (TicketsService) a pass is built from. */
interface PassableTicket {
  id: string;
  serial: string;
  status: string;
  holderName: string | null;
  ticketType: string;
  event: { title: string };
  startsAt: Date | string;
  timezone?: string | null;
  seatLabel: string | null;
  venueName: string | null;
  bookingRef: string;
  qrToken: string | null;
  vendorBarcode?: string | null;
  /** Set when the show (or its event) was cancelled: no pass, the ticket cannot be used. */
  showCancellation?: { scope: string } | null;
}

/**
 * Projects an existing VALID ticket into an Apple or Google wallet pass. A pass is never a
 * separate ticket: it reuses the ticket source of truth, its QR payload and its per-ticket
 * authorization (account holder via `getForUser`, guest via their emailed access link).
 *
 * Fails closed. A provider without credentials, or a ticket that is not ACTIVE (cancelled,
 * refunded, transferred away, checked in, expired), yields no pass. Every attempt is audited.
 */
@Injectable()
export class WalletPassService {
  constructor(
    private readonly tickets: TicketsService,
    private readonly guests: GuestBookingService,
    private readonly walletConfig: WalletConfigService,
    private readonly apple: AppleWalletAdapter,
    private readonly google: GoogleWalletAdapter,
    private readonly audit: AuditService,
  ) {}

  providersStatus() {
    return { providers: this.walletConfig.publicStatus() };
  }

  /** Signed `.pkpass` for a ticket the signed-in user may view. */
  async applePassForUser(user: RequestUser, ticketId: string): Promise<Buffer> {
    const ticket = await this.tickets.getForUser(user, ticketId);
    return this.issue(ticket, 'apple', user.id);
  }

  /** Signed "Save to Google Wallet" URL for a ticket the signed-in user may view. */
  async googleLinkForUser(user: RequestUser, ticketId: string): Promise<{ saveUrl: string }> {
    const ticket = await this.tickets.getForUser(user, ticketId);
    return { saveUrl: await this.issue(ticket, 'google', user.id) };
  }

  /** Guests prove ownership with the emailed access link; the ticket must be on that booking. */
  async applePassForGuest(accessToken: string, ticketId: string): Promise<Buffer> {
    const ticket = await this.guests.ticketForAccessToken(accessToken, ticketId);
    return this.issue(ticket, 'apple', null);
  }

  async googleLinkForGuest(accessToken: string, ticketId: string): Promise<{ saveUrl: string }> {
    const ticket = await this.guests.ticketForAccessToken(accessToken, ticketId);
    return { saveUrl: await this.issue(ticket, 'google', null) };
  }

  private async issue(
    ticket: PassableTicket,
    provider: 'apple',
    actor: string | null,
  ): Promise<Buffer>;
  private async issue(
    ticket: PassableTicket,
    provider: 'google',
    actor: string | null,
  ): Promise<string>;
  private async issue(
    ticket: PassableTicket,
    provider: WalletProvider,
    actor: string | null,
  ): Promise<Buffer | string> {
    const cfg = this.walletConfig.forProvider(provider);
    const audit = (metadata: Record<string, unknown>) =>
      this.audit.record({
        actorUserId: actor ?? undefined,
        action: 'WALLET_PASS_GENERATE',
        entityType: 'Ticket',
        entityId: ticket.id,
        metadata: { provider, guest: actor === null, ...metadata },
      });

    if (!walletProviderCanIssue(cfg.status)) {
      await audit({ status: 'unavailable' });
      throw new AppException(
        ErrorCodes.NOT_FOUND,
        `${provider === 'apple' ? 'Apple' : 'Google'} Wallet is not available.`,
        HttpStatus.NOT_FOUND,
      );
    }
    if (!walletPassEligible(ticket.status)) {
      await audit({ status: 'refused', ticketStatus: ticket.status });
      throw new AppException(
        ErrorCodes.CONFLICT,
        `This ticket is ${ticket.status.toLowerCase().replace(/_/g, ' ')} and cannot be added to a wallet.`,
        HttpStatus.CONFLICT,
      );
    }
    if (ticket.showCancellation) {
      await audit({ status: 'refused', reason: 'SHOW_CANCELLED' });
      throw new AppException(
        ErrorCodes.CONFLICT,
        'This show was cancelled, so its ticket cannot be added to a wallet.',
        HttpStatus.CONFLICT,
      );
    }
    /*
      A transferred ticket's QR belongs to its new holder and is withheld from this caller; a
      pass built without it would be a pass for a ticket they gave away.
    */
    const gateCode = ticket.vendorBarcode ?? ticket.qrToken;
    if (!gateCode) {
      await audit({ status: 'refused', reason: 'NO_GATE_CODE' });
      throw new AppException(
        ErrorCodes.CONFLICT,
        'This ticket was transferred to someone else, so it cannot be added to a wallet here.',
        HttpStatus.CONFLICT,
      );
    }

    const projection: WalletPassProjection = {
      ticketId: ticket.id,
      serial: ticket.serial,
      eventTitle: ticket.event.title,
      startsAt: new Date(ticket.startsAt).toISOString(),
      timeZone: ticket.timezone ?? null,
      holderName: ticket.holderName,
      ticketType: ticket.ticketType,
      seatLabel: ticket.seatLabel,
      venueName: ticket.venueName,
      bookingRef: ticket.bookingRef,
      // Whatever opens the gate: the other cinema's barcode for a vendor seat, else our QR.
      qrToken: gateCode,
    };
    const result =
      provider === 'apple' ? this.apple.build(cfg, projection) : this.google.build(cfg, projection);
    await audit({ status: 'issued' });
    return result;
  }
}
