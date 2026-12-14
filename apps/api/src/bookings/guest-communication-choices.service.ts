import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { guestChoiceText } from '@eticketsgo/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { AppException, ErrorCodes } from '../common/errors';
import { CommunicationConsentService } from '../engagement/communication-consent.service';
import { ConsentPurpose } from '../engagement/consent-purpose';
import { AnonymousSessionService } from './orchestration/booking-owner';
import { GuestSessionVerifier } from './guest-session';

/** The source written on every row this service records. Set here, never by the client. */
export const GUEST_CHECKOUT_SOURCE = 'guest-checkout';

export const guestChoicesSchema = z
  .object({
    feedbackRequests: z.boolean().optional(),
    organizerUpdates: z.boolean().optional(),
    /** The version of the words the buyer saw, e.g. `guest-checkout/v1`. */
    wordingVersion: z.string().trim().min(1).max(64),
    locale: z.string().trim().max(16).optional(),
  })
  .strict();
export type GuestChoicesInput = z.infer<typeof guestChoicesSchema>;

/** Only a booking somebody paid for (or a free one that was confirmed) carries a choice. */
const PAID_STATUSES = ['CONFIRMED', 'PARTIALLY_REFUNDED'];

export interface GuestChoicesResult {
  recorded: Array<'FEEDBACK_REQUESTS' | 'ORGANIZER_UPDATES'>;
}

/**
 * The optional email choices a guest made at checkout, recorded as consent evidence.
 *
 * ── WHAT IS RECORDED ───────────────────────────────────────────────────────────────
 * Only a box the buyer TICKED, as a granted consent row: purpose, source `guest-checkout`, time,
 * the version and exact words shown, the language, the booking, and the address on the booking
 * (as a hash, like every consent row). An unticked box writes nothing. It is not a "no": a buyer
 * who said yes last month and left the box empty today has not withdrawn anything.
 *
 * ── WHY ONLY AFTER PAYMENT, AND ONLY FROM THE BROWSER THAT BOOKED ──────────────────
 * A guest address is not verified. If a hold were enough, anybody could type a stranger's
 * address into checkout, tick the boxes and abandon the hold. So the booking must be paid for
 * (or a confirmed free booking), the caller must hold the session the booking was created with
 * (`BOUND`, as strictly as the claim route), and the address comes from the booking, never from
 * the request. A choice is recorded once per booking and purpose: a repeat (a reload, a retry) adds nothing.
 *
 * ── WHAT IT NEVER DOES ─────────────────────────────────────────────────────────────
 * Lift a suppression. An earlier unsubscribe from this organizer, an "unsubscribe from all
 * marketing email" or a complaint all stay in force: only the person's own account settings can
 * lift those (`liftSuppression: false` below). And it never
 * touches transactional mail: tickets, receipts, refunds and event changes are sent regardless.
 */
@Injectable()
export class GuestCommunicationChoicesService {
  private readonly logger = new Logger('GuestCommunicationChoices');

  constructor(
    private readonly prisma: PrismaService,
    private readonly consent: CommunicationConsentService,
    private readonly sessions: GuestSessionVerifier,
    private readonly anon: AnonymousSessionService,
  ) {}

  async record(
    bookingId: string,
    anonymousToken: string | undefined,
    input: GuestChoicesInput,
    context: { ipAddress?: string | null; userAgent?: string | null },
  ): Promise<GuestChoicesResult> {
    if (!this.anon.isWellFormed(anonymousToken)) {
      throw new AppException(
        ErrorCodes.UNAUTHORIZED,
        'A valid guest checkout session is required.',
        HttpStatus.UNAUTHORIZED,
      );
    }
    const booking = await this.prisma.booking.findFirst({
      where: { id: bookingId, userId: null },
      select: {
        id: true,
        status: true,
        buyerEmail: true,
        guestSessionHash: true,
        organizationId: true,
        event: { select: { organization: { select: { name: true } } } },
      },
    });
    if (!booking) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Booking not found.', HttpStatus.NOT_FOUND);
    }
    if ((await this.sessions.verify(booking, anonymousToken)) !== 'BOUND') {
      throw new AppException(
        ErrorCodes.FORBIDDEN,
        'This booking was not started in this browser.',
        HttpStatus.FORBIDDEN,
      );
    }
    if (!PAID_STATUSES.includes(booking.status)) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'Email choices are saved once the booking is confirmed.',
        HttpStatus.CONFLICT,
      );
    }
    const locale = input.locale || 'en';
    const organizer = booking.event?.organization?.name ?? '';
    // Unknown wording is refused, not stored: a consent row must say what was shown.
    if (guestChoiceText(input.wordingVersion, locale, 'feedbackRequests', organizer) === null) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'These email choices are out of date. Reload the page.',
        HttpStatus.BAD_REQUEST,
      );
    }

    const wanted: Array<{
      purpose: 'FEEDBACK_REQUESTS' | 'ORGANIZER_UPDATES';
      organizationId: string | null;
      text: string;
    }> = [];
    if (input.feedbackRequests === true) {
      wanted.push({
        purpose: ConsentPurpose.FEEDBACK_REQUESTS,
        organizationId: null,
        text: guestChoiceText(input.wordingVersion, locale, 'feedbackRequests', organizer)!,
      });
    }
    if (input.organizerUpdates === true) {
      wanted.push({
        purpose: ConsentPurpose.ORGANIZER_UPDATES,
        organizationId: booking.organizationId,
        text: guestChoiceText(input.wordingVersion, locale, 'organizerUpdates', organizer)!,
      });
    }
    if (wanted.length === 0) return { recorded: [] };

    // Once per booking and purpose: a second call (a reload, a retry) adds nothing.
    const already = await this.prisma.communicationConsent.findMany({
      where: { bookingId: booking.id, source: GUEST_CHECKOUT_SOURCE },
      select: { purpose: true },
    });
    const done = new Set(already.map((r) => r.purpose));
    const recorded: GuestChoicesResult['recorded'] = [];
    await this.prisma.$transaction(async (tx) => {
      for (const choice of wanted) {
        if (done.has(choice.purpose)) continue;
        await this.consent.record(
          { userId: null, email: booking.buyerEmail },
          { purpose: choice.purpose, organizationId: choice.organizationId, granted: true },
          {
            source: GUEST_CHECKOUT_SOURCE,
            ipAddress: context.ipAddress ?? null,
            userAgent: context.userAgent ?? null,
            actorUserId: null,
            liftSuppression: false,
            evidence: {
              bookingId: booking.id,
              wordingVersion: input.wordingVersion,
              wordingText: choice.text,
              locale,
            },
          },
          tx,
        );
        recorded.push(choice.purpose);
      }
    });
    if (recorded.length) {
      this.logger.log(`guest choices recorded for booking ${booking.id}: ${recorded.join(',')}`);
    }
    return { recorded };
  }
}
