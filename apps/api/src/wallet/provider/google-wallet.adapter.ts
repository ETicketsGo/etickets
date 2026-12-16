import { createHash, createSign } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { WalletPassProjection } from '@eticketsgo/shared-types';
import { WalletConfigService, type ResolvedWalletConfig } from '../wallet-config.service';

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const idPart = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, '_');
const loc = (value: string) => ({ defaultValue: { language: 'en-US', value } });

/**
 * Google Wallet adapter: a signed "Save to Google Wallet" link.
 *
 * The link is `https://pay.google.com/gp/v/save/<JWT>` where the JWT is RS256-signed with the
 * service-account private key and carries the EventTicketClass and EventTicketObject inline
 * (a "fat" JWT, so no Wallet API call is needed to issue). The barcode is the ticket's own QR
 * payload. The object id is derived from the ticket id, so saving twice never duplicates.
 * Revoking a saved pass later (state EXPIRED via the Wallet API) is not built.
 */
@Injectable()
export class GoogleWalletAdapter {
  readonly kind = 'google' as const;

  constructor(private readonly walletConfig: WalletConfigService) {}

  build(cfg: ResolvedWalletConfig, p: WalletPassProjection, now: Date = new Date()): string {
    const signing = this.walletConfig.googleSigning();
    if (!signing) throw new Error('Google Wallet signing material is not configured.');
    const issuerId = cfg.ids.issuerId;

    // One class per show (event + start + venue), so every ticket to it shares one class.
    const showKey = createHash('sha1')
      .update(`${p.eventTitle}|${p.startsAt}|${p.venueName ?? ''}`)
      .digest('hex')
      .slice(0, 16);
    const classId = `${issuerId}.show_${showKey}`;
    const objectId = `${issuerId}.ticket_${idPart(p.ticketId)}`;

    const eventTicketClass = {
      id: classId,
      issuerName: 'ETicketsGo',
      reviewStatus: 'UNDER_REVIEW',
      eventName: loc(p.eventTitle),
      ...(p.venueName ? { venue: { name: loc(p.venueName), address: loc(p.venueName) } } : {}),
      dateTime: { start: p.startsAt },
    };
    const eventTicketObject = {
      id: objectId,
      classId,
      state: 'ACTIVE',
      ticketNumber: p.serial,
      ticketType: loc(p.ticketType),
      ...(p.holderName ? { ticketHolderName: p.holderName } : {}),
      barcode: { type: 'QR_CODE', value: p.qrToken },
      ...(p.seatLabel ? { seatInfo: { seat: loc(p.seatLabel) } } : {}),
      textModulesData: [{ id: 'booking', header: 'Booking', body: p.bookingRef }],
    };

    const header = { alg: 'RS256', typ: 'JWT' };
    const claims = {
      iss: signing.serviceAccountEmail,
      aud: 'google',
      typ: 'savetowallet',
      iat: Math.floor(now.getTime() / 1000),
      origins: [],
      payload: { eventTicketClasses: [eventTicketClass], eventTicketObjects: [eventTicketObject] },
    };
    const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
    const signature = createSign('RSA-SHA256').update(input).sign(signing.privateKey);
    return `https://pay.google.com/gp/v/save/${input}.${b64url(signature)}`;
  }
}
