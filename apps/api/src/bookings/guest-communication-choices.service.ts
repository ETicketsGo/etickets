import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { guestChoiceText } from '@eticketsgo/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { AppException, ErrorCodes } from '../common/errors';
import { CommunicationConsentService } from '../engagement/communication-consent.service';
import { ConsentPurpose, GUEST_CHECKOUT_SOURCE } from '../engagement/consent-purpose';
import { AnonymousSessionService } from './orchestration/booking-owner';
import { GuestSessionVerifier } from './guest-session';

export { GUEST_CHECKOUT_SOURCE };

/** The languages the boxes are shown in. Anything else is refused, never stored. */
export const GUEST_CHOICE_LOCALES = ['en', 'fr-CA'] as const;

export const guestChoicesSchema = z
  .object({
    feedbackRequests: z.boolean().optional(),
    organizerUpdates: z.boolean().optional(),
    /** The version of the words the buyer saw, e.g. `guest-checkout/v1`. */
    wordingVersion: z.string().trim().min(1).max(64),
    locale: z.enum(GUEST_CHOICE_LOCALES).optional(),
  })
  .strict();
export type GuestChoicesInput = z.infer<typeof guestChoicesSchema>;

/** Only a booking somebody paid for (or a free one that was confirmed) carries a choice. */
const PAID_STATUSES = ['CONFIRMED', 'PARTIALLY_REFUNDED'];

export interface GuestChoicesResult {
  recorded: Array<'FEEDBACK_REQUESTS' | 'ORGANIZER_UPDATES'>;
  /** Ticked but not recorded: organizer news on a free booking (see below). */
  notRecorded: Array<'ORGANIZER_UPDATES'>;
}

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: unknown })?.code === 'P2002';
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
 * address into checkout, tick the boxes and abandon the hold. So the booking must be confirmed
 * (organizer news: PAID, never free; the "How was it?" box may be on a free one), the caller
 * must hold the session the booking was created with (`BOUND`, as strictly as the claim
 * route), and the address comes from the booking, never from the request. A choice is recorded
 * once per booking and purpose (unique index): a reload, a retry or a race adds nothing.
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
        totalMinor: true,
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
    /*
      Organizer news needs a PAID booking (independent review of #791). A free booking costs
      nothing, so it would let anybody sign a stranger's address up to an organizer's campaigns.
      The "How was it?" box is still taken on a free booking: it is one email about that event,
      and it stops at the first unsubscribe.
    */
    const paid = Number(booking.totalMinor) > 0;
    /*
      A stop stands (re-review of #791): if this address turned this organizer's news off on
      its own (the follow screen, an unsubscribe link), a guest tick does not turn it back on.
      Writing the tick would make it the newest row, and campaigns and the follow screen read
      the newest row. Nothing is written, and the buyer is told the choice was not saved.
    */
    const stopped =
      input.organizerUpdates === true &&
      paid &&
      (await this.consent.organizerStopStands(
        booking.buyerEmail,
        booking.organizationId,
        ConsentPurpose.ORGANIZER_UPDATES,
      ));
    const notRecorded: GuestChoicesResult['notRecorded'] = [];
    if (input.organizerUpdates === true && (!paid || stopped))
      notRecorded.push('ORGANIZER_UPDATES');
    if (input.organizerUpdates === true && paid && !stopped) {
      wanted.push({
        purpose: ConsentPurpose.ORGANIZER_UPDATES,
        organizationId: booking.organizationId,
        text: guestChoiceText(input.wordingVersion, locale, 'organizerUpdates', organizer)!,
      });
    }
    if (wanted.length === 0) return { recorded: [], notRecorded };

    // Once per booking and purpose: a second call (a reload, a retry) adds nothing.
    const already = await this.prisma.communicationConsent.findMany({
      where: { bookingId: booking.id, source: GUEST_CHECKOUT_SOURCE },
      select: { purpose: true },
    });
    const done = new Set(already.map((r) => r.purpose));
    const recorded: GuestChoicesResult['recorded'] = [];
    for (const choice of wanted) {
      if (done.has(choice.purpose)) continue;
      /*
        One transaction per choice, so a second request racing this one (two tabs, a retry)
        hits the unique (bookingId, purpose) index on ONE choice and loses only that one: the
        row and its audit entry roll back together, and the other request's row stands.
      */
      try {
        await this.prisma.$transaction(async (tx) => {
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
        });
        recorded.push(choice.purpose);
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
      }
    }
    if (recorded.length) {
      this.logger.log(`guest choices recorded for booking ${booking.id}: ${recorded.join(',')}`);
    }
    return { recorded, notRecorded };
  }
}
