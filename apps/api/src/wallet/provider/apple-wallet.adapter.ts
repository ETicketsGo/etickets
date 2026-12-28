import { Injectable } from '@nestjs/common';
import { PKPass } from 'passkit-generator';
import type { WalletPassProjection } from '@eticketsgo/shared-types';
import { WalletConfigService, type ResolvedWalletConfig } from '../wallet-config.service';
import { PASS_ICON_PNG, PASS_LOGO_PNG } from './pass-artwork';

/** "Sat, Jan 4, 2031, 8:00 PM PST" in the show's own zone, never the server's or the phone's. */
export function showTimeLabel(startsAtIso: string, timeZone: string | null): string {
  const base = {
    weekday: 'short',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  } as const;
  try {
    return new Intl.DateTimeFormat('en-US', { ...base, timeZone: timeZone ?? 'UTC' }).format(
      new Date(startsAtIso),
    );
  } catch {
    // An unknown zone name must not stop a ticket being added; fall back to UTC and say so.
    return new Intl.DateTimeFormat('en-US', { ...base, timeZone: 'UTC' }).format(
      new Date(startsAtIso),
    );
  }
}

/**
 * Apple Wallet adapter: builds and SIGNS an installable `.pkpass` (eventTicket).
 *
 * The barcode is the ticket's own QR payload — the pass is a projection, not a new ticket.
 * The pass carries what the ticket screen already shows (event, venue, show time, seat, type,
 * attendee name, booking reference) and no email or phone. The Pass Type ID certificate, key
 * and Apple's WWDR certificate come from the environment and never leave this method.
 * Updating a pass after issue (the web service) is not built; see the wallet follow-ups.
 */
@Injectable()
export class AppleWalletAdapter {
  readonly kind = 'apple' as const;

  constructor(private readonly walletConfig: WalletConfigService) {}

  build(cfg: ResolvedWalletConfig, p: WalletPassProjection): Buffer {
    const signing = this.walletConfig.appleSigning();
    if (!signing) throw new Error('Apple Wallet signing material is not configured.');

    const pass = new PKPass(
      { 'icon.png': PASS_ICON_PNG, 'icon@2x.png': PASS_ICON_PNG, 'logo.png': PASS_LOGO_PNG },
      {
        wwdr: signing.wwdr,
        signerCert: signing.signerCert,
        signerKey: signing.signerKey,
        ...(signing.signerKeyPassphrase
          ? { signerKeyPassphrase: signing.signerKeyPassphrase }
          : {}),
      },
      {
        formatVersion: 1,
        passTypeIdentifier: cfg.ids.passTypeIdentifier,
        teamIdentifier: cfg.ids.teamIdentifier,
        // One pass per ticket: the serial is the ticket id, so adding twice replaces, not duplicates.
        serialNumber: p.ticketId,
        organizationName: 'ETicketsGo',
        description: `${p.eventTitle} ticket`,
        logoText: 'ETicketsGo',
        backgroundColor: 'rgb(24, 24, 27)',
        foregroundColor: 'rgb(255, 255, 255)',
        labelColor: 'rgb(200, 200, 205)',
      },
    );
    pass.type = 'eventTicket';
    pass.setRelevantDates([{ date: new Date(p.startsAt) }]);
    pass.setBarcodes({
      message: p.qrToken,
      format: 'PKBarcodeFormatQR',
      messageEncoding: 'iso-8859-1',
    });
    pass.primaryFields.push({ key: 'event', label: 'EVENT', value: p.eventTitle });
    pass.secondaryFields.push(
      { key: 'when', label: 'DATE AND TIME', value: showTimeLabel(p.startsAt, p.timeZone) },
      ...(p.venueName ? [{ key: 'venue', label: 'VENUE', value: p.venueName }] : []),
    );
    pass.auxiliaryFields.push(
      { key: 'type', label: 'TICKET', value: p.ticketType },
      ...(p.seatLabel ? [{ key: 'seat', label: 'SEAT', value: p.seatLabel }] : []),
      ...(p.holderName ? [{ key: 'holder', label: 'ATTENDEE', value: p.holderName }] : []),
    );
    pass.backFields.push({ key: 'ref', label: 'Booking', value: p.bookingRef });
    return pass.getAsBuffer();
  }
}
