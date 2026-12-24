import { HttpStatus, Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import {
  AdminPermission,
  BookingStatus,
  EventStatus,
  NotificationType,
  PaymentStatus,
  RefundStatus,
  Role,
  SessionStatus,
  TicketStatus,
  isReservedEmail,
} from '@eticketsgo/shared-types';
import type { RefundRequestInput } from '@eticketsgo/validation';
import { PrismaService } from '../prisma/prisma.service';
import { PaymentsService } from '../payments/payments.service';
import { ReceiptsService } from '../receipts/receipts.service';
import { InventoryService } from '../inventory/inventory.service';
import { OrgAccessService } from '../tenancy/org-access.service';
import { AuditService } from '../audit/audit.service';
import { NotificationService } from '../notifications/notification.service';
import { AppException, ErrorCodes } from '../common/errors';
import { checkRefundEligibility } from './refund-eligibility';
import { refundTaxForTickets, ticketNetPrices } from './refund-tax';
import {
  assessRetry,
  providerRefsOf,
  type ProviderLookupFact,
  type RefundHistoryEntry,
  type RetryFacts,
} from './refund-retry';
import { RefundProviderCalls, type CallOutcome } from './refund-provider-call';
import { recheckAfter, type Reconciliation } from './refund-reconcile';
import { ACCEPTED_TRANSFERS, currentHolderUserId, isTransferred } from '../tickets/ticket-holder';
import type { RequestUser } from '../common/decorators';
import { MetricsService } from '../metrics/metrics.service';
import { SHOW_ZONE_SCREEN_SELECT, showTimezone } from '../spaces/space-owner';
import { groupScopeWhere, type GroupScope } from '../admin/group-scope';
import { countryWhere } from '../admin/country-filter';
import { allOf, dayRangeWhere, type ListFilters } from '../admin/list-filters';

/** Refund rows that hold or consume a ticket's refund allocation. */
const OPEN_REFUND_STATUSES = [
  RefundStatus.REQUESTED,
  RefundStatus.PROCESSING,
  RefundStatus.COMPLETED,
] as const;

/**
 * Everything a refund request has to read off the booking, in one place.
 *
 * Named rather than inlined because two entry points now load it — the account route and the
 * guest access link — and the eligibility body below depends on every relation being present.
 * A second, slightly different `include` at the guest entry is how a check silently stops
 * being made: `tickets.invites` missing makes every ticket read as never transferred, and
 * `taxLines` missing makes a refund return the ticket price and keep the tax.
 */
const REFUND_BOOKING_INCLUDE = {
  // The organizer's policy travels with the booking, so eligibility is decided by
  // their terms rather than by a constant in platform code.
  eventSession: { select: { startsAt: true } },
  event: { select: { refundsEnabled: true, refundCutoffHours: true } },
  // Accepted transfers travel with each ticket, so the refund can tell whose it is now.
  tickets: { include: { invites: ACCEPTED_TRANSFERS } },
  taxLines: true,
} satisfies Prisma.BookingInclude;

type BookingForRefund = Prisma.BookingGetPayload<{ include: typeof REFUND_BOOKING_INCLUDE }>;

/**
 * Who is asking for a refund, and what their asking has already proven.
 *
 * ── WHY THIS EXISTS ────────────────────────────────────────────────────────────────
 * Guest self-service needed a second door into the refund request, and the dangerous way to
 * build it is a second copy of the rules: the organizer's cutoff, the cash refusal, the
 * transferred-ticket rule, the per-booking lock, the "never more than was paid" ceiling. Two
 * copies drift, and the copy that drifts is the one nobody looks at — so the rules stayed in
 * ONE body and everything that differs between an account and a link-holder was pushed out
 * into this shape.
 *
 * Nothing here decides whether the caller is allowed to ask. That is settled at the door:
 * `request` checks booking ownership, and the guest entry is only reached after a live access
 * token AND the address the booking was paid with have both been proven.
 */
interface RefundRequester {
  /**
   * The account recorded as having asked, or null for a guest.
   *
   * Null is a fact, not a gap: a guest booking has no account behind it, so there is no user
   * id to name and inventing one would put a stranger's id on somebody else's refund.
   */
  userId: string | null;
  /** Platform staff act on the booking as a whole; a customer acts on their own tickets. */
  staff: boolean;
  /**
   * Whether this requester still holds a given ticket — the transferred-ticket rule, asked in
   * whichever way is correct for who is asking.
   *
   * A predicate rather than a user id, because the account path compares against a real id
   * while a guest has none, and `currentHolderUserId(...) === null` would read as "yes, the
   * caller holds it" for every ticket whose holder cannot be named. Fail-closed is the guest's
   * own predicate saying so explicitly.
   */
  holds: (ticket: { invites?: readonly { acceptedByUserId: string | null }[] }) => boolean;
  /** What the audit trail records about where the request came from. */
  via: 'ACCOUNT' | 'GUEST_ACCESS_LINK';
  /**
   * Whether to email the address that PAID that a refund has been requested.
   *
   * True only for a guest access link, and that is the whole reason the notice exists: a link
   * is forwardable, so the person asking may not be the person whose money it is. The buyer
   * finds out while it is still a request rather than when their tickets stop working.
   *
   * False for the account path, deliberately. A signed-in buyer asking for their own refund
   * already sees it in their wallet, and adding an email to a flow that has never sent one is a
   * product decision rather than a side effect of closing that hole.
   */
  notifyBuyer: boolean;
}

@Injectable()
export class RefundsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly payments: PaymentsService,
    private readonly inventory: InventoryService,
    private readonly access: OrgAccessService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationService,
    private readonly metrics: MetricsService,
    private readonly receipts: ReceiptsService,
  ) {
    this.calls = new RefundProviderCalls(this.prisma, this.payments, this.audit);
  }

  /** Every create-refund call goes through here: see `refund-provider-call.ts`. */
  private readonly calls: RefundProviderCalls;

  /** The booking a refund request is about, with everything the rules below read. */
  private async loadForRefund(bookingId: string): Promise<BookingForRefund> {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: REFUND_BOOKING_INCLUDE,
    });
    if (!booking)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Booking not found.', HttpStatus.NOT_FOUND);
    return booking;
  }

  /**
   * A signed-in buyer (or platform staff) asking for a refund.
   *
   * This method is the OWNERSHIP check and nothing else. Every rule about whether a refund may
   * happen at all lives in {@link createRequest}, which the guest access-link entry calls too —
   * see {@link RefundRequester} for why that split exists.
   */
  async request(user: RequestUser, input: RefundRequestInput) {
    const booking = await this.loadForRefund(input.bookingId);
    /*
      The buyer, and nobody else, on this route. Platform staff used to pass here for ANY
      booking on the platform, by role alone and with no capability - and as `staff`, which
      lifts the transferred-ticket rule and, on a free booking, cancels the tickets on the spot.
      No console uses it: staff work refunds from the admin queue. It is refused, and the
      attempt recorded, until somebody decides which capability should open it.
    */
    if (booking.userId !== user.id) {
      if (this.access.isPlatformAdmin(user)) {
        await this.access.recordPlatformRefusal(user, {
          organizationId: booking.organizationId,
          entityType: 'Booking',
          entityId: booking.id,
          operation: 'refund.request-for-customer',
        });
      }
      /*
        The holder of a transferred ticket, told why rather than refused as a stranger.

        Found by QA: a recipient asking to refund a ticket they were given got "You cannot refund
        this booking." — true, but it reads as a fault. A refund returns money to the card that
        paid, which is the buyer's, so letting the recipient trigger it would void their ticket
        and pay somebody else. Refunds of transferred tickets therefore stay with the organizer,
        and the recipient is told so plainly.
      */
      const holdsATicket = booking.tickets.some(
        (t) => currentHolderUserId({ booking, invites: t.invites }) === user.id,
      );
      if (holdsATicket) {
        throw new AppException(
          ErrorCodes.REFUND_NOT_ELIGIBLE,
          'This ticket was transferred to you. Refunds for transferred tickets are handled by the organizer — please contact them.',
          HttpStatus.CONFLICT,
        );
      }
      throw new AppException(
        ErrorCodes.FORBIDDEN,
        'You cannot refund this booking.',
        HttpStatus.FORBIDDEN,
      );
    }

    return this.createRequest(
      {
        userId: user.id,
        // Only the buyer reaches this point, so never staff; see the check above.
        staff: false,
        holds: (ticket) => currentHolderUserId({ booking, invites: ticket.invites }) === user.id,
        via: 'ACCOUNT',
        notifyBuyer: false,
      },
      booking,
      input,
    );
  }

  /**
   * A refund asked for by somebody holding a guest access link.
   *
   * ── WHAT PROVES THE CALLER MAY ASK ─────────────────────────────────────────────────
   * Not this method. Control is settled before it is called, in `GuestBookingService`: a live
   * access token AND the email address the booking was paid with, compared in constant time.
   * The emailed link is forwardable, so the link alone opens the tickets and never the money.
   *
   * ── AND WHAT IS DELIBERATELY NOT HERE ──────────────────────────────────────────────
   * Any eligibility rule. This body is the two facts that differ from the account path — no
   * actor user id, and a guest holds every ticket that has not been transferred away — handed
   * to the same {@link createRequest} the account route uses. A guest refund therefore lands in
   * exactly the state an account refund lands in, in the same organizer queue, and a change to
   * the organizer's cutoff policy cannot apply to one door and not the other.
   */
  /**
   * Open a refund because the SHOW was cancelled, not because anybody asked.
   *
   * ── WHY THIS IS A THIRD DOOR AND NOT A FOURTH PIPELINE ─────────────────────────────
   * It is the same {@link createRequest} the account and guest routes use, so a cancellation
   * refund gets the per-booking advisory lock, the refundable-balance ceiling, the cash
   * refusal, the transferred-ticket rule, the tax split and the audit row - all of it, without
   * a second implementation of money that could drift from the first.
   *
   * Only two things differ, and both follow from nobody having asked:
   *
   *   - `sessionCancelled` lifts the organizer's cut-off and their refunds-off switch. Those
   *     rules protect an organizer from a late buyer; neither is about a show that is not
   *     happening. See `refund-eligibility.ts`.
   *   - The requester is the platform. There is no user to name: the booking may be a guest's,
   *     and putting the cancelling organizer's id on the buyer's refund would misrecord who
   *     asked. `staff: true` is what that means here - the platform acting on the whole
   *     booking - and it is the same flag an admin-initiated refund already carries.
   *
   * It does NOT move money. The refund lands REQUESTED, in the same queue a buyer's request
   * lands in, and an authorised human approves it. That is deliberate: `BOOKING_REFUND_POLICY_
   * MODE` is MANUAL_ONLY and the money automation is production-forbidden, so this creates an
   * obligation that cannot be silently ignored rather than quietly paying people from an event
   * handler.
   *
   * Idempotent by the same check every other door uses: a booking that already has an OPEN
   * refund is left alone, so a redelivered event, a retry and the sweep cannot stack refunds
   * on one booking.
   */
  async openForCancelledSession(bookingId: string, reason: string) {
    const booking = await this.loadForRefund(bookingId);
    return this.createRequest(
      {
        userId: null,
        staff: true,
        // The platform acts on the booking as a whole; no ticket is "held" by it.
        holds: () => true,
        via: 'ACCOUNT',
        /*
          The buyer is told. They did not ask for this and may not be watching the page, so
          the refund notice is the first they hear that their money is coming back.
        */
        notifyBuyer: true,
      },
      booking,
      { bookingId, reason },
      { sessionCancelled: true },
    );
  }

  async requestAsGuest(input: RefundRequestInput) {
    const booking = await this.loadForRefund(input.bookingId);
    /*
      A booking with an owner is not a guest booking, whatever token was presented.

      Belt and braces: the guest service resolves the booking with `userId: null` in the WHERE
      clause, so this cannot normally be reached. It is here because an access-token row
      OUTLIVES a claim — the token is not deleted when the booking is attached to an account —
      and "the link stops moving money once the booking has an owner" must be true in the
      service that moves the money, not only in the one that reads it.
    */
    if (booking.userId !== null) {
      throw new AppException(
        ErrorCodes.FORBIDDEN,
        'This booking belongs to an account. Sign in to request a refund.',
        HttpStatus.FORBIDDEN,
      );
    }
    return this.createRequest(
      {
        userId: null,
        // A link-holder is never staff, whoever they are. Staff act through the admin console.
        staff: false,
        // A guest booking's tickets cannot be transferred (that needs two accounts), so this is
        // true for all of them — stated as the rule rather than assumed, so a ticket that somehow
        // HAS moved on is excluded rather than silently refunded to the wrong person.
        holds: (ticket) => !isTransferred({ booking, invites: ticket.invites }),
        via: 'GUEST_ACCESS_LINK',
        notifyBuyer: true,
      },
      booking,
      input,
    );
  }

  /**
   * Whether a refund may happen, and the refund row if it may. ONE copy, two doors.
   *
   * Everything from here down applied to account refunds before guest self-service existed and
   * applies unchanged: the cash refusal, the organizer's cutoff, the transferred-ticket rule,
   * the per-booking advisory lock, the refundable-balance ceiling, the free-booking branch.
   */
  private async createRequest(
    requester: RefundRequester,
    booking: BookingForRefund,
    input: RefundRequestInput,
    /** Set only by {@link openForCancelledSession}; see `refund-eligibility.ts`. */
    options: { sessionCancelled?: boolean } = {},
  ) {
    /*
      Cash never passed through a gateway, so there is nothing online to send it back through.

      A cash booking has no Payment row, and an approved refund with no provider named went to
      the default provider — which on QA is the mock, and reports COMPLETED for money that was
      never returned. The money is in the venue's till; it goes back across the same counter.
    */
    if (booking.paymentMethod === 'CASH') {
      throw new AppException(
        ErrorCodes.REFUND_NOT_ELIGIBLE,
        'This booking was paid in cash at the venue. Cash refunds are handled at the venue, not online.',
        HttpStatus.CONFLICT,
      );
    }

    const eligibility = checkRefundEligibility({
      bookingStatus: booking.status as BookingStatus,
      sessionStartsAt: booking.eventSession.startsAt,
      now: new Date(),
      refundsEnabled: booking.event?.refundsEnabled,
      policyHours: booking.event?.refundCutoffHours,
      sessionCancelled: options.sessionCancelled,
    });
    if (!eligibility.eligible) {
      throw new AppException(
        ErrorCodes.REFUND_NOT_ELIGIBLE,
        eligibility.reason ?? 'Not eligible.',
        HttpStatus.CONFLICT,
      );
    }

    /*
      A ticket the buyer has transferred is no longer theirs to cash in.

      An accepted transfer moves the ticket to its recipient, but the booking still names the
      buyer — so the buyer could give a ticket away and then refund it, leaving the recipient
      holding a voided ticket and the buyer holding the money. For the buyer, only tickets they
      still hold are refundable, and naming one they gave away is refused outright rather than
      quietly dropped. Platform staff act on the booking as a whole and are not limited by it.
    */
    const actingAsStaff = requester.staff;
    const heldByCaller = (t: (typeof booking.tickets)[number]) => requester.holds(t);
    if (
      !actingAsStaff &&
      input.ticketIds?.length &&
      booking.tickets.some((t) => input.ticketIds!.includes(t.id) && !heldByCaller(t))
    ) {
      throw new AppException(
        ErrorCodes.REFUND_NOT_ELIGIBLE,
        'One or more of these tickets has been transferred to someone else and can no longer be refunded by you.',
        HttpStatus.CONFLICT,
      );
    }
    const ownTickets = actingAsStaff ? booking.tickets : booking.tickets.filter(heldByCaller);

    /*
      ── A FREE BOOKING IS CANCELLED, NOT REFUNDED ─────────────────────────────────────────
      A request on a booking that cost nothing used to create a ₹0 refund: a row in the
      organizer's queue and the platform's, asking somebody to approve returning no money, with
      the tickets still live and the seats still taken until they got round to it. There is
      nothing to decide and nothing to pay back, so the tickets are cancelled here and now.

      After every check above, deliberately. Whose tickets these are, the organizer's refund
      terms and how close the session is still decide what may be given back — being free
      changes only that no money moves.
    */
    if (booking.totalMinor === 0) {
      /*
        No REFUND_REQUESTED notice on this branch, and not by omission: nothing was requested.
        The tickets are cancelled here and now, so the message a buyer is owed is "your tickets
        were cancelled" — BOOKING_CANCELLED — which `cancelFreeTickets` sends, guest or account.
        Sending a refund-request notice for a refund that will never exist would put a customer
        on hold waiting for money that was never taken.

        Except when the SHOW was cancelled: that cause has its own message, SHOW_CANCELLED, and
        one booking is told about one cause once. See `cancelFreeTickets` for why it is written
        here and not left to the fan-out.
      */
      return this.cancelFreeTickets(requester, booking, ownTickets, input, {
        tell:
          options.sessionCancelled === true
            ? NotificationType.SHOW_CANCELLED
            : NotificationType.BOOKING_CANCELLED,
      });
    }

    const items = await this.prisma.bookingItem.findMany({ where: { bookingId: booking.id } });
    // What each ticket actually cost after the booking's discount — see `ticketNetPrices`.
    // Priced across EVERY ticket on the booking, transferred or not, so the shares still add up.
    const { netByTicket, bookingTicketsMinor } = ticketNetPrices(items, booking.tickets, booking);

    /*
      Reading the open refunds and creating this one are a single step per booking.

      Two requests for the same tickets arriving together both read "nothing covers these yet"
      and both created a refund; both could then be approved and paid. The advisory lock is
      keyed on the booking, so the second request waits for the first to commit and then sees
      its refund in `priorRefunds`. Scoped to the transaction, so it cannot be left held.
    */
    const refund = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`refund-request:${booking.id}`}))`;

      /*
        Tickets already covered by an open (requested/processing/completed) refund must not be
        refunded again. Nor may tickets on a FAILED refund held for manual review: its provider
        call lost its answer and the provider could not say whether it paid, so a second refund
        for the same tickets could pay the customer twice.
      */
      const priorRefunds = await tx.refund.findMany({
        where: {
          bookingId: booking.id,
          OR: [
            { status: { in: [...OPEN_REFUND_STATUSES] } },
            { status: RefundStatus.FAILED, manualReviewReason: { not: null } },
          ],
        },
      });
      const alreadyCovered = new Set(priorRefunds.flatMap((r) => r.ticketIds));

      // Only ACTIVE/CHECKED_IN tickets are refundable — apply the status filter even
      // when the client supplies ticketIds (so already-refunded ids can't sneak in).
      const refundable = (
        input.ticketIds?.length
          ? ownTickets.filter((t) => input.ticketIds!.includes(t.id))
          : ownTickets
      ).filter(
        (t) =>
          (t.status === TicketStatus.ACTIVE || t.status === TicketStatus.CHECKED_IN) &&
          !alreadyCovered.has(t.id),
      );
      if (refundable.length === 0) {
        throw new AppException(
          ErrorCodes.REFUND_NOT_ELIGIBLE,
          'No refundable tickets in this booking.',
          HttpStatus.CONFLICT,
        );
      }
      const targetTickets = refundable;
      const ticketsMinor = targetTickets.reduce((s, t) => s + (netByTicket.get(t.id) ?? 0), 0);

      /*
      Tax charged on the tickets being returned goes back with them.

      Booking and payment fees do NOT — that is the platform's long-standing policy and this
      change does not touch it. Tax is different in kind: it was collected because a taxable
      supply happened, and undoing the supply undoes the reason for collecting it. Keeping it
      would mean the customer paid tax on a ticket they no longer hold.

      HOW it goes back depends on how it was charged — inside the ticket price or added to it,
      on the tickets or on the fees — which is decided per line in `refundTaxForTickets`. Treating every
      line as added refunded Indian GST twice and refused the refund as exceeding the balance.
      Nothing here decides WHAT rate applies — that is TaxRule configuration, and with none
      active this whole block is zero.

      Both figures are after the discount, because tax was levied on the discounted price.
    */
      /*
        ── WHO CANCELLED DECIDES WHAT COMES BACK ─────────────────────────────────────────
        A buyer who changes their mind gets the tickets and their tax. A buyer whose show was
        cancelled gets everything they paid, fees included: they did nothing, and the thing
        they bought is not happening. Making them absorb our fee for our cancellation is the
        one case where the long-standing fee rule produces the wrong answer.

        Same machinery, two inputs. The amount is still bounded by what was collected, still
        written as one REQUESTED refund by the same code path, still carries the same states,
        audit and execution controls. Only the figure differs, and only on this branch.
      */
      const cancellation = options.sessionCancelled === true;

      /*
        Fee tax comes back only when the fees do. Worked out for THESE tickets by their place
        in the booking, so a booking's partial refunds together return each tax line exactly
        and the credit note, given the same tickets, states the same figure.
      */
      const tax = refundTaxForTickets(
        booking.taxLines ?? [],
        netByTicket,
        targetTickets.map((t) => t.id),
        bookingTicketsMinor,
        { includeFeeTax: cancellation },
      );
      const taxMinor = tax.taxMinor;

      const priorAmount = priorRefunds.reduce((s, r) => s + r.amountMinor, 0);

      /*
        Everything still owed on the booking, not a figure rebuilt from parts. Rebuilding it
        as tickets + fees + tax would be a second definition of "what they paid" that could
        drift from `totalMinor`, and the invariant below compares against `totalMinor`. Taking
        the remainder directly means a cancellation lands exactly on the boundary rather than
        near it, and a booking already partly refunded returns only what is left.
      */
      const amountMinor = cancellation
        ? Math.max(0, booking.totalMinor - priorAmount)
        : ticketsMinor + tax.addedMinor;

      /*
        The part of that which is ours, not the organizer's.

        Settlement charges them `amountMinor - taxAddedMinor`, which for a normal refund is
        the ticket face value - exactly their gross. The remainder on a cancellation is the
        fees, which were never in their gross, so it is recorded here and taken off their
        share. Derived by subtraction rather than re-adding the fee columns, so it cannot
        disagree with the amount actually being returned.
      */
      const platformFeeRefundedMinor = cancellation
        ? Math.max(0, amountMinor - tax.addedMinor - ticketsMinor)
        : 0;

      /*
        The organizer's OWN fee on these tickets goes back to them on a cancellation.

        In ORGANIZER_PAYS and SHARED the organizer paid (part of) the platform fee out of their
        ticket money (`organizerFeeMinor`). On any show or event cancellation - theirs or an
        admin's - the platform gives up its fee whoever was paying it, so the organizer is never
        left down that fee as well (nor as well as the processing cost, when they bear it).
        It rides on the refund and comes off their share (`organizerShareOfRefund`), so the payout,
        allocations and reports take it from one rule.

        Pro-rata by ticket value and worked out CUMULATIVELY over the booking's cancellation
        refunds: the running total owed so far minus what earlier cancellation refunds already
        returned. Partial refunds therefore add up to the fee exactly, never twice and never a
        rounding unit over. A buyer's own earlier refund keeps its fee (policy), so its tickets
        do not count here.
      */
      let organizerFeeReturnedMinor = 0;
      if (cancellation && booking.organizerFeeMinor > 0 && bookingTicketsMinor > 0) {
        const priorCancelled = priorRefunds.filter((r) => r.sessionCancelled);
        const priorCancelledTicketsMinor = priorCancelled.reduce(
          (s, r) => s + r.ticketIds.reduce((t, id) => t + (netByTicket.get(id) ?? 0), 0),
          0,
        );
        const priorReturned = priorCancelled.reduce((s, r) => s + r.organizerFeeReturnedMinor, 0);
        const owedSoFar = Math.round(
          (booking.organizerFeeMinor *
            Math.min(bookingTicketsMinor, priorCancelledTicketsMinor + ticketsMinor)) /
            bookingTicketsMinor,
        );
        organizerFeeReturnedMinor = Math.max(
          0,
          Math.min(booking.organizerFeeMinor - priorReturned, owedSoFar - priorReturned),
        );
      }

      // Never let cumulative refunds exceed what was paid.
      if (priorAmount + amountMinor > booking.totalMinor) {
        throw new AppException(
          ErrorCodes.REFUND_NOT_ELIGIBLE,
          'Refund amount exceeds the remaining refundable balance.',
          HttpStatus.CONFLICT,
        );
      }

      const created = await tx.refund.create({
        data: {
          bookingId: booking.id,
          organizationId: booking.organizationId,
          amountMinor,
          taxMinor,
          /*
            The part of that tax which was ADDED to the price rather than sitting inside it.
            Recorded because it decides WHOSE money the refund returns: tax inside the ticket
            price was the organizer's revenue and comes off their settlement, while tax added
            on top was collected and kept by the platform. Zero in an inclusive-tax market.
          */
          taxAddedMinor: tax.addedMinor,
          platformFeeRefundedMinor,
          /*
            A show or event cancellation refund: the buyer gets everything back and the organizer's
            own fee comes back to them, whoever cancelled. WHO bears the processing fee the provider
            keeps is the cancellation's recorded decision (`EventSession.cancellationCostBearer`),
            read when the refund completes (`CancellationCostService`), charged to an organizer
            once per payment. A buyer's own refund never carries a cost.
          */
          sessionCancelled: cancellation,
          organizerFeeReturnedMinor,
          reason: input.reason,
          status: RefundStatus.REQUESTED,
          ticketIds: targetTickets.map((t) => t.id),
          // Null for a guest: there is no account behind the booking to name as the requester.
          requestedByUserId: requester.userId,
        },
      });

      /*
        The buyer is told inside the transaction that records the request, for the reason the
        completion notice gives: "a refund was asked for" and "the person whose money it is
        knows a refund was asked for" must not be able to come apart. Enqueued after the commit,
        a crash in between leaves an unwanted request nobody was warned about.

        `refundId` is what separates one notice from the next — a booking can be refunded in
        parts, and two partial requests of the same amount are two real requests.
      */
      if (requester.notifyBuyer) {
        await this.notifications.sendCritical(tx, {
          type: NotificationType.REFUND_REQUESTED,
          // Null: a guest booking has no account, so there is no inbox to file it in. The
          // address that paid is the only recipient there is.
          userId: booking.userId,
          toEmail: booking.buyerEmail,
          bookingId: booking.id,
          payload: {
            bookingId: booking.id,
            refundId: created.id,
            reference: booking.reference ?? '',
            currency: booking.currency,
            amountMinor: created.amountMinor,
            /*
              Opened because the organizer cancelled the show, not asked for by anybody. The
              notice otherwise warns "if you did not ask for this, contact the organizer" -
              which a buyer whose show was called off reads as their money being taken.
            */
            ...(options.sessionCancelled ? { showCancelled: true } : {}),
          },
        });
      }
      return created;
    });
    await this.audit.record({
      actorUserId: requester.userId,
      organizationId: booking.organizationId,
      action: 'REFUND_REQUESTED',
      entityType: 'Refund',
      entityId: refund.id,
      // `via` is the only record of WHERE the request came from. With no actor user id, a guest
      // refund is otherwise indistinguishable from a system-generated one in the audit trail —
      // and "somebody with the emailed link asked for this" is the fact a dispute turns on.
      metadata: { amountMinor: refund.amountMinor, via: requester.via },
    });
    return refund;
  }

  /**
   * Cancel tickets on a booking that cost nothing, at once, with no refund row.
   *
   * ── WHAT IT DOES INSTEAD OF A REFUND ──────────────────────────────────────────────
   * Everything a completed refund does to the tickets and nothing it does to money: the tickets
   * stop being valid, their seats and counters go back through the booking's own inventory
   * strategy, and a booking with nothing live left on it becomes CANCELLED. No Refund row, so no
   * ₹0 line in the organizer's queue, the platform's queue or a settlement report; no gateway;
   * no credit note against a sale of nothing.
   *
   * The tickets end CANCELLED rather than REFUNDED. Check-in refuses both alike, and "refunded"
   * on a ticket nobody paid for would be the one untrue word on the buyer's screen — and a
   * refund in every report that counts refunded tickets.
   *
   * ── EXACTLY ONCE ──────────────────────────────────────────────────────────────────
   * Under the same per-booking lock `request` takes, and claim-first: the conditional status
   * change on the tickets runs before any stock moves, and if it changes fewer tickets than it
   * was given — a concurrent cancellation, a check-in scan landing in between — the transaction
   * rolls back with nothing released. Stock only ever goes back for tickets this call voided.
   */
  private async cancelFreeTickets(
    requester: RefundRequester,
    booking: {
      id: string;
      organizationId: string;
      eventSessionId: string;
      seatBased: boolean;
      status: string;
    },
    ownTickets: { id: string; status: string; ticketTypeId: string; seatId: string | null }[],
    input: RefundRequestInput,
    /** What the buyer is told when the booking ends: their own cancellation, or the show's. */
    notify: {
      tell: typeof NotificationType.BOOKING_CANCELLED | typeof NotificationType.SHOW_CANCELLED;
    },
  ) {
    const LIVE: string[] = [TicketStatus.ACTIVE, TicketStatus.CHECKED_IN];
    const outcome = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`refund-request:${booking.id}`}))`;

      // A ticket an earlier request still covers — a ₹0 refund queued before this path existed,
      // say — stays with that request rather than being cancelled out from under it.
      const priorRefunds = await tx.refund.findMany({
        where: { bookingId: booking.id, status: { in: [...OPEN_REFUND_STATUSES] } },
        select: { ticketIds: true },
      });
      const alreadyCovered = new Set(priorRefunds.flatMap((r) => r.ticketIds));
      const targets = (
        input.ticketIds?.length
          ? ownTickets.filter((t) => input.ticketIds!.includes(t.id))
          : ownTickets
      ).filter((t) => LIVE.includes(t.status) && !alreadyCovered.has(t.id));
      if (targets.length === 0) {
        throw new AppException(
          ErrorCodes.REFUND_NOT_ELIGIBLE,
          'No tickets in this booking can be cancelled.',
          HttpStatus.CONFLICT,
        );
      }

      const claimed = await tx.ticket.updateMany({
        where: {
          id: { in: targets.map((t) => t.id) },
          status: { in: [TicketStatus.ACTIVE, TicketStatus.CHECKED_IN] },
        },
        data: { status: TicketStatus.CANCELLED },
      });
      if (claimed.count !== targets.length) {
        throw new AppException(
          ErrorCodes.CONFLICT,
          'Some of these tickets changed while they were being cancelled. Refresh and try again.',
          HttpStatus.CONFLICT,
        );
      }

      // The booking's own seating, so seats go back to the map they came from — as in `process`.
      await this.inventory.forSeating(booking.seatBased).refund(tx, {
        eventSessionId: booking.eventSessionId,
        tickets: targets.map((t) => ({ ticketTypeId: t.ticketTypeId, seatId: t.seatId })),
      });

      // Counted after the claim and inside the lock: the tickets read before it may be stale.
      const remaining = await tx.ticket.count({
        where: {
          bookingId: booking.id,
          status: { in: [TicketStatus.ACTIVE, TicketStatus.CHECKED_IN] },
        },
      });
      if (remaining === 0) {
        // Reads back what the buyer's message names, in the same statement that ends it.
        const ended = await tx.booking.update({
          where: { id: booking.id },
          data: { status: BookingStatus.CANCELLED, cancelledAt: new Date() },
          select: {
            userId: true,
            buyerEmail: true,
            reference: true,
            event: {
              select: { title: true, venue: { select: { timezone: true, country: true } } },
            },
            eventSession: {
              select: { startsAt: true, screen: { select: SHOW_ZONE_SCREEN_SELECT } },
            },
          },
        });
        /*
          The buyer is told their booking has ended, in the transaction that ends it, so the
          cancellation and the message owed for it commit or roll back as one fact (see
          `sendCritical`). Nothing told anybody before: the template existed and no code sent
          it, so a buyer who cancelled heard nothing and had no record of having done it.

          Only when the BOOKING ends. Giving back one ticket of three leaves a live booking, and
          "your booking has been cancelled" would be untrue; the wallet shows that ticket as
          cancelled.

          ONE message per booking per cause. The buyer's own cancellation is BOOKING_CANCELLED.
          A cancelled show is SHOW_CANCELLED, never both - and it is written HERE for a free
          booking, not left to the fan-out, because the fan-out tells only bookings that are
          still live (or cash ones the counter voided). Cancelling an event opens the
          cancellation "refunds" at once, before the ShowCancelled event reaches the fan-out,
          so a free booking was already CANCELLED by the time the fan-out looked, and nobody
          told its holder their show was off. When the fan-out got there first it has told
          them already, and the dedupe key (the booking) makes this write a no-op.

          To the booking's own addressee, whoever asked: the account, or the address a guest
          paid with. The same payload shape the fan-out writes, so the two cannot read
          differently. Free: no money was taken, so the message says there is nothing to refund.
        */
        await this.notifications.sendCritical(tx, {
          type: notify.tell,
          userId: ended?.userId ?? null,
          toEmail: ended?.buyerEmail ?? null,
          bookingId: booking.id,
          payload: {
            bookingId: booking.id,
            reference: ended?.reference ?? '',
            eventTitle: ended?.event?.title ?? '',
            startsAt: ended?.eventSession?.startsAt?.toISOString() ?? '',
            timeZone: showTimezone(ended?.eventSession?.screen, ended?.event?.venue) ?? '',
            refundStatus: 'NOTHING_TO_REFUND',
          },
        });
      }
      return {
        ticketIds: targets.map((t) => t.id),
        bookingStatus: remaining === 0 ? BookingStatus.CANCELLED : booking.status,
      };
    });

    await this.audit.record({
      actorUserId: requester.userId,
      organizationId: booking.organizationId,
      action: 'FREE_TICKETS_CANCELLED',
      entityType: 'Booking',
      entityId: booking.id,
      metadata: {
        ticketIds: outcome.ticketIds,
        bookingStatus: outcome.bookingStatus,
        reason: input.reason,
        via: requester.via,
      },
    });
    // `amountMinor` is the field a refund answer carries, stated as the zero it is, so a client
    // reading the result of a refund request sees correctly that nothing is owed.
    return {
      outcome: 'CANCELLED' as const,
      bookingId: booking.id,
      bookingStatus: outcome.bookingStatus,
      ticketIds: outcome.ticketIds,
      amountMinor: 0,
    };
  }

  async listForBookingOwner(user: RequestUser, bookingId: string) {
    const booking = await this.prisma.booking.findUnique({ where: { id: bookingId } });
    if (!booking)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Booking not found.', HttpStatus.NOT_FOUND);
    if (booking.userId !== user.id) {
      // The admin console's booking page lists these. A read of a customer's booking, so the
      // capability that reads bookings, checked and audited rather than granted by role.
      if (!this.access.isPlatformAdmin(user)) {
        throw new AppException(ErrorCodes.FORBIDDEN, 'Forbidden.', HttpStatus.FORBIDDEN);
      }
      await this.access.assertPlatformCapability(user, {
        permission: AdminPermission.BOOKING_READ,
        operation: 'refund.list-for-booking',
        organizationId: booking.organizationId,
        entityType: 'Booking',
        entityId: booking.id,
        message: 'Forbidden.',
      });
    }
    return this.prisma.refund.findMany({ where: { bookingId }, orderBy: { createdAt: 'desc' } });
  }

  /**
   * The platform refund queue.
   *
   * Search reaches the database. It used to filter the fetched page in the browser, so a buyer
   * chasing their money was findable only if their request happened to be among the newest
   * fifteen - which is the opposite of who needs chasing.
   */
  async adminList(
    status: RefundStatus | undefined,
    page: number,
    pageSize: number,
    query?: string,
    scope: GroupScope & ListFilters = {},
  ) {
    const created = dayRangeWhere(scope.from, scope.to);
    const where: Prisma.RefundWhereInput = {
      /*
        Every condition in one `AND`. The group scope, the event and the country all reach through
        `booking`, and spreading them side by side would let one silently erase another - a list
        that quietly dropped its scope would show every row while the summary above it named one
        group.
      */
      AND: allOf(
        groupScopeWhere('refunds', scope),
        status ? { status } : null,
        query
          ? {
              OR: [
                { booking: { buyerEmail: { contains: query, mode: 'insensitive' } } },
                { booking: { reference: { contains: query, mode: 'insensitive' } } },
              ],
            }
          : null,
        countryWhere('refunds', scope.country),
        // The refund's own organizer, the column the queue and its summary are keyed on.
        scope.organizationId ? { organizationId: scope.organizationId } : null,
        scope.eventId ? { booking: { eventId: scope.eventId } } : null,
        // When it was ASKED for - the date the queue shows on every row.
        created ? { createdAt: created } : null,
      ) as Prisma.RefundWhereInput[],
    };
    const [total, data] = await this.prisma.$transaction([
      this.prisma.refund.count({ where }),
      this.prisma.refund.findMany({
        where,
        skip: (page - 1) * pageSize,
        take: pageSize,
        orderBy: { createdAt: 'desc' },
        // A Refund has no currency column; it is paid back in its booking's. Without it the
        // queue formatted every amount as rupees.
        include: {
          booking: {
            select: {
              buyerEmail: true,
              eventId: true,
              currency: true,
              reference: true,
              event: { select: { title: true } },
            },
          },
        },
      }),
    ]);
    return { data, meta: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) } };
  }

  /**
   * One refund from the platform queue, by id.
   *
   * The admin detail page used to look for the refund inside the newest hundred rows of the
   * list, so an older request — the ones most likely to need chasing — showed "not found".
   * Same shape as a list row, so the page reads it the same way.
   */
  async adminGet(refundId: string) {
    const refund = await this.prisma.refund.findUnique({
      where: { id: refundId },
      include: {
        booking: {
          select: {
            buyerEmail: true,
            eventId: true,
            currency: true,
            /*
              What somebody chasing this refund needs to find it anywhere else: the reference
              the buyer quotes, the event, and the payment it goes back to - the provider and
              its reference are what the provider's own dashboard is searched by.
            */
            reference: true,
            event: { select: { title: true } },
            payment: { select: { id: true, provider: true, providerRef: true, status: true } },
          },
        },
      },
    });
    if (!refund) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Refund not found.', HttpStatus.NOT_FOUND);
    }
    return refund;
  }

  /**
   * One organization's refunds.
   *
   * `adminList` above is deliberately unscoped — it is the platform's queue. An organizer
   * reaching for it would see every seller's refunds, so this is a separate query with the
   * tenant filter applied in the WHERE clause rather than after the fact. Membership is
   * asserted first, so a caller cannot read another organization's book by passing its id.
   *
   * Owners and managers only. A refund row carries the buyer's name and email and the money
   * returned to them; check-in staff scan tickets at the door and have no need to read either.
   */
  async listForOrganization(
    user: RequestUser,
    organizationId: string,
    opts: { status?: RefundStatus; page?: number; pageSize?: number; eventId?: string } = {},
  ) {
    await this.access.assertMember(user, organizationId, [
      Role.ORGANIZER_OWNER,
      Role.ORGANIZER_MANAGER,
    ]);
    const page = Math.max(1, opts.page ?? 1);
    const pageSize = Math.min(100, Math.max(1, opts.pageSize ?? 20));
    // The tenant filter stays first and unconditional; the event only narrows inside it.
    const where = {
      organizationId,
      ...(opts.status ? { status: opts.status } : {}),
      ...(opts.eventId ? { booking: { eventId: opts.eventId } } : {}),
    };
    const [total, data] = await this.prisma.$transaction([
      this.prisma.refund.count({ where }),
      this.prisma.refund.findMany({
        where,
        skip: (page - 1) * pageSize,
        take: pageSize,
        orderBy: { createdAt: 'desc' },
        include: {
          booking: {
            select: {
              id: true,
              reference: true,
              buyerName: true,
              buyerEmail: true,
              currency: true,
              totalMinor: true,
              event: { select: { id: true, title: true } },
            },
          },
          creditNote: { select: { id: true, number: true } },
        },
      }),
    ]);
    // A phone-only account's placeholder is never shown to an organizer (it carries the phone).
    const shown = data.map((r) =>
      r.booking && isReservedEmail(r.booking.buyerEmail)
        ? { ...r, booking: { ...r.booking, buyerEmail: null } }
        : r,
    );
    return {
      data: shown,
      meta: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) },
    };
  }

  /** Admin (or organizer owner) decides a refund; on approval, money + tickets settle. */
  /**
   * Platform staff need REFUND_APPROVE to decide a refund.
   *
   * A super admin holds it by role. Everyone else needs the grant — which is the whole
   * point of the split: a refund desk can investigate a request and cannot pay it out.
   */
  private async assertMayApproveAsStaff(
    user: RequestUser,
    refund: { id: string; organizationId: string },
  ) {
    // The same rule as before (super admin by role, anybody else by grant), now through the
    // shared check so the decision - allowed or refused - is on the audit log as well.
    await this.access.assertPlatformCapability(user, {
      permission: AdminPermission.REFUND_APPROVE,
      operation: 'refund.decide',
      organizationId: refund.organizationId,
      entityType: 'Refund',
      entityId: refund.id,
      message: 'Approving a refund needs the REFUND_APPROVE permission.',
    });
  }

  async process(user: RequestUser, refundId: string, decision: 'APPROVE' | 'REJECT') {
    const refund = await this.prisma.refund.findUnique({ where: { id: refundId } });
    if (!refund)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Refund not found.', HttpStatus.NOT_FOUND);
    /*
      Two audiences, two different questions.

      An organizer refunding their own customer needs to own the booking — their money,
      their decision. A member of platform staff needs the REFUND_APPROVE capability, which
      the refund desk deliberately does not hold: reviewing a request moves no money and
      approving one does, irreversibly.

      Checked here rather than with a route decorator because a decorator applies to every
      caller, and gating the route locked organizers out of their own console.
    */
    if (this.access.isPlatformAdmin(user)) {
      await this.assertMayApproveAsStaff(user, refund);
    } else {
      await this.access.assertMember(user, refund.organizationId, [Role.ORGANIZER_OWNER]);
    }
    if (refund.status !== RefundStatus.REQUESTED) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        `Refund already ${refund.status}.`,
        HttpStatus.CONFLICT,
      );
    }

    /*
      The refund of a cancelled show is the buyer's 100% back, whoever cancelled (owner rule
      2026-12-13), so the organizer may approve it but not refuse it. An admin with
      REFUND_APPROVE still can (a duplicate, a buyer already paid back another way), on the record.
    */
    if (decision === 'REJECT' && refund.sessionCancelled && !this.access.isPlatformAdmin(user)) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'This refund is for a cancelled show: the buyer gets everything back. Approve it, or ask ETicketsGo support if it should not be paid.',
        HttpStatus.CONFLICT,
        { reason: 'CANCELLATION_REFUND_NOT_REJECTABLE' },
      );
    }

    if (decision === 'REJECT') {
      // Atomic claim: only one caller can transition REQUESTED → REJECTED.
      const claim = await this.prisma.refund.updateMany({
        where: { id: refundId, status: RefundStatus.REQUESTED },
        data: { status: RefundStatus.REJECTED, processedByUserId: user.id },
      });
      if (claim.count !== 1) {
        throw new AppException(
          ErrorCodes.CONFLICT,
          'Refund is already being processed.',
          HttpStatus.CONFLICT,
        );
      }
      await this.audit.record({
        actorUserId: user.id,
        organizationId: refund.organizationId,
        action: 'REFUND_REJECTED',
        entityType: 'Refund',
        entityId: refundId,
      });
      return this.prisma.refund.findUnique({ where: { id: refundId } });
    }

    /*
      A cash booking cannot be refunded online — see the same refusal in `request`. Checked
      before the claim so a request that predates that refusal stays REQUESTED and can still
      be rejected, rather than being sent to whichever provider happens to be the default.
    */
    const paidHow = await this.prisma.booking.findUnique({
      where: { id: refund.bookingId },
      select: { paymentMethod: true },
    });
    if (paidHow?.paymentMethod === 'CASH' && refund.amountMinor > 0) {
      throw new AppException(
        ErrorCodes.REFUND_NOT_ELIGIBLE,
        'This booking was paid in cash at the venue. Cash refunds are handled at the venue, not online.',
        HttpStatus.CONFLICT,
      );
    }

    // Atomic claim BEFORE any money moves: prevents concurrent double-approval
    // (and thus double provider refunds). Only the winner proceeds.
    const claim = await this.prisma.refund.updateMany({
      where: { id: refundId, status: RefundStatus.REQUESTED },
      data: { status: RefundStatus.PROCESSING, processedByUserId: user.id },
    });
    if (claim.count !== 1) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'Refund is already being processed.',
        HttpStatus.CONFLICT,
      );
    }
    return this.payClaimed(user, refund);
  }

  /**
   * Everything after a refund has been claimed (moved to PROCESSING by its caller): check the
   * tickets, ask the provider once, then void the tickets, issue the credit note and tell the
   * customer - or mark it FAILED.
   *
   * Shared by an approval and by a retry of a refund that failed before the provider accepted
   * it, so a retried refund goes through exactly the code an approved one does. The caller must
   * hold the claim: nothing here re-checks the status.
   */
  private async payClaimed(
    user: RequestUser,
    refund: {
      id: string;
      bookingId: string;
      organizationId: string;
      amountMinor: number;
      reason: string;
      ticketIds: string[];
      createdAt: Date;
    },
    opts: { trigger?: 'APPROVAL' | 'ADMIN_RETRY'; known?: KnownAnswer } = {},
  ) {
    const refundId = refund.id;
    const booking = await this.prisma.booking.findUnique({
      where: { id: refund.bookingId },
      include: {
        tickets: true,
        items: true,
        // Title, status and venue: what the cancellation SMS names, and whether the show's
        // own cancellation already told the buyer (see BOOKING_CANCELLED below).
        event: {
          select: {
            experienceType: true,
            title: true,
            status: true,
            venue: { select: { timezone: true, country: true } },
          },
        },
        eventSession: {
          select: { startsAt: true, status: true, screen: { select: SHOW_ZONE_SCREEN_SELECT } },
        },
      },
    });
    if (!booking) {
      await this.prisma.refund.update({
        where: { id: refundId },
        data: { status: RefundStatus.FAILED },
      });
      throw new AppException(ErrorCodes.NOT_FOUND, 'Booking not found.', HttpStatus.NOT_FOUND);
    }

    /*
      Every ticket this refund names must still be live BEFORE any money moves.

      The provider used to be called first and the ticket status looked at afterwards, so a
      refund whose tickets had already gone back through another refund still paid out — and
      then voided nothing. Refused here, the second payout never happens.
    */
    const stillLive = new Set(
      booking.tickets
        .filter((t) => t.status === TicketStatus.ACTIVE || t.status === TicketStatus.CHECKED_IN)
        .map((t) => t.id),
    );
    const gone = refund.ticketIds.filter((id) => !stillLive.has(id));
    if (gone.length > 0) {
      await this.prisma.refund.update({
        where: { id: refundId },
        data: { status: RefundStatus.FAILED },
      });
      await this.audit.record({
        actorUserId: user.id,
        organizationId: refund.organizationId,
        action: 'REFUND_TICKETS_NOT_LIVE',
        entityType: 'Refund',
        entityId: refundId,
        metadata: { ticketIds: gone },
      });
      throw new AppException(
        ErrorCodes.CONFLICT,
        'Some tickets on this refund have already been refunded or cancelled, so nothing was paid out.',
        HttpStatus.CONFLICT,
        { ticketIds: gone },
      );
    }

    const payment = await this.prisma.payment.findUnique({
      where: { bookingId: refund.bookingId },
    });

    /*
      Nothing was captured, so there is nothing to reverse.

      A free booking has no Payment row at all — deliberately, so it never appears in a
      settlement report that cannot balance. Cancelling one still has to do everything else a
      cancellation does: void the tickets, hand the seats back, record the refund, notify the
      customer. Only the gateway leg is absent, and asking a gateway to return zero rupees
      against a payment it never took would fail loudly for no reason.

      Narrow on purpose: this needs BOTH no payment row and a zero amount. A booking that owes
      a real refund but has lost its payment row is a fault, and quietly marking it COMPLETED
      would be the platform keeping a customer's money.
    */
    const nothingWasCaptured = !payment && refund.amountMinor === 0;

    /*
      The provider is asked once (after the claim), with this refund's stable key. A lost answer
      is settled by asking the provider, never by resending blindly: see `refund-provider-call.ts`.
      On anything but an answer the refund is marked FAILED rather than left stuck in PROCESSING.

      `known` is a retry that found this refund already made at the provider: it is recorded
      as the provider's answer and no money call is made at all.
    */
    let providerResult: { providerRef: string; status?: 'COMPLETED' | 'PROCESSING' | 'FAILED' };
    try {
      providerResult = nothingWasCaptured
        ? { providerRef: `free:${refund.bookingId}`, status: 'COMPLETED' }
        : await this.providerAnswer(user, refund, payment, booking.currency, opts);
    } catch (err) {
      await this.prisma.refund
        .update({ where: { id: refundId }, data: { status: RefundStatus.FAILED } })
        .catch(() => undefined);
      throw err;
    }

    /*
      The provider's answer decides what the row says.

      A refund the gateway refused came back FAILED and was then marked COMPLETED, with the
      tickets voided — the customer told their money was on its way when it was not.

      A refund the gateway ACCEPTED but has not yet paid (Razorpay's `pending`) stays PROCESSING.
      The tickets still go back now, because the refund is committed at the provider; the row
      becomes COMPLETED when `refund.processed` arrives, or FAILED on `refund.failed`, both in
      the Razorpay webhook processor. Until then it sits in the admin queue under PROCESSING.
    */
    if (providerResult.status === 'FAILED') {
      await this.prisma.refund.update({
        where: { id: refundId },
        data: {
          status: RefundStatus.FAILED,
          providerRef: providerResult.providerRef,
          ...SETTLED_REVIEW,
        },
      });
      await this.audit.record({
        actorUserId: user.id,
        organizationId: refund.organizationId,
        action: 'REFUND_FAILED',
        entityType: 'Refund',
        entityId: refundId,
        metadata: { amountMinor: refund.amountMinor, providerRef: providerResult.providerRef },
      });
      throw new AppException(
        ErrorCodes.PAYMENT_PROVIDER_UNAVAILABLE,
        'The payment provider refused this refund. No tickets were cancelled.',
        HttpStatus.BAD_GATEWAY,
        // A definite answer, as opposed to a call that threw: see `refund-retry.ts`.
        { providerOutcome: 'REFUSED', providerRef: providerResult.providerRef },
      );
    }
    const settledStatus =
      providerResult.status === 'PROCESSING' ? RefundStatus.PROCESSING : RefundStatus.COMPLETED;

    // Only void tickets that are still live; return their stock via the
    // experience's inventory strategy (frees movie seats + decrements counters).
    // The booking's own seating, so seats go back to the map they came from and counters
    // go back to the counter — see the same call in the confirmation path.
    const strategy = this.inventory.forSeating(booking.seatBased);
    const voided = booking.tickets.filter(
      (t) =>
        refund.ticketIds.includes(t.id) &&
        (t.status === TicketStatus.ACTIVE || t.status === TicketStatus.CHECKED_IN),
    );

    await this.prisma.$transaction(async (tx) => {
      if (voided.length > 0) {
        await tx.ticket.updateMany({
          where: { id: { in: voided.map((t) => t.id) } },
          data: { status: TicketStatus.REFUNDED },
        });
        await strategy.refund(tx, {
          eventSessionId: booking.eventSessionId,
          tickets: voided.map((t) => ({ ticketTypeId: t.ticketTypeId, seatId: t.seatId })),
        });
      }

      const remainingActive = booking.tickets.filter(
        (t) =>
          !refund.ticketIds.includes(t.id) &&
          (t.status === TicketStatus.ACTIVE || t.status === TicketStatus.CHECKED_IN),
      ).length;
      const bookingStatus =
        remainingActive === 0 ? BookingStatus.REFUNDED : BookingStatus.PARTIALLY_REFUNDED;
      const paymentStatus =
        remainingActive === 0 ? PaymentStatus.REFUNDED : PaymentStatus.PARTIALLY_REFUNDED;

      await tx.booking.update({ where: { id: booking.id }, data: { status: bookingStatus } });
      await tx.payment.updateMany({
        where: { bookingId: booking.id },
        data: { status: paymentStatus },
      });
      await tx.refund.update({
        where: { id: refundId },
        data: {
          status: settledStatus,
          processedByUserId: user.id,
          providerRef: providerResult.providerRef,
          ...SETTLED_REVIEW,
        },
      });

      // The refund is reversed with a credit note, in the same transaction that completes
      // it. The original receipt is never edited — it recorded a sale that genuinely
      // happened, and rewriting it would destroy the audit trail the pair exists to provide.
      await this.receipts.issueCreditNote(tx, refundId);

      /*
        Told in the same transaction that completes the refund, for the same reason the
        credit note is issued in it: "the money went back" and "the customer knows the money
        went back" must not be able to come apart. Enqueued after the commit, a crash in
        between leaves somebody's refund invisible to them, and nothing to retry.

        The reference and currency travel with it so the notice can name the booking the way
        the customer knows it, and show the amount as money rather than minor units.

        `refundId` is what makes duplicate suppression correct here. A booking can be
        refunded in parts, and two partial refunds of the same amount are two real refunds --
        so the refund's own id, not the booking's, separates one notice from the next.
      */
      await this.notifications.sendCritical(tx, {
        type: NotificationType.REFUND_COMPLETED,
        userId: booking.userId,
        toEmail: booking.buyerEmail,
        payload: {
          bookingId: booking.id,
          refundId,
          reference: booking.reference ?? '',
          currency: booking.currency,
          amountMinor: refund.amountMinor,
          // The wording follows the real stage: see the REFUND_COMPLETED template.
          stage: settledStatus === RefundStatus.COMPLETED ? 'completed' : 'processing',
          eventTitle: booking.event?.title ?? '',
          /*
            Whether this refund ended the booking. The buyer's email is this one: the
            BOOKING_CANCELLED written below is SMS only, so the email says the booking is now
            cancelled here rather than in a second email about the same thing (EMAIL-3).
          */
          bookingEnded: remainingActive === 0,
        },
      });

      /*
        ── A PAID BOOKING THAT HAS ENDED: BOOKING_CANCELLED, AS AN SMS ONLY ───────────────
        Only when this refund ended the booking (nothing live left), in the transaction that
        ends it, so it commits with the cancellation or not at all.

        SMS only. The email and the inbox already carry REFUND_COMPLETED, written just above;
        a second email saying the same thing is noise. SMS is not in BOOKING_CANCELLED's policy,
        so this writes a row only when SMS_TRANSACTIONAL_TYPES names BOOKING_CANCELLED and the
        account has a verified number in an enabled market. Off (the default), nothing is written.

        The approved wording says "check your account for refund details, if applicable" and
        claims nothing about the money, so it is true whether the provider has paid
        (COMPLETED) or only accepted (PROCESSING). No `refundStatus` either: that field means
        "nothing to refund" to the templates.

        Once per booking: BOOKING_CANCELLED dedupes on the booking id per channel, the same key
        the free-cancel path uses, and a booking is either free or paid. Not when the show or
        the event was cancelled: SHOW_CANCELLED is that booking's one message about it.
      */
      const showCalledOff =
        booking.eventSession?.status === SessionStatus.CANCELLED ||
        booking.event?.status === EventStatus.CANCELLED;
      if (remainingActive === 0 && !showCalledOff) {
        await this.notifications.sendCritical(tx, {
          type: NotificationType.BOOKING_CANCELLED,
          userId: booking.userId,
          toEmail: booking.buyerEmail,
          bookingId: booking.id,
          channels: ['sms'],
          payload: {
            bookingId: booking.id,
            reference: booking.reference ?? '',
            eventTitle: booking.event?.title ?? '',
            startsAt: booking.eventSession?.startsAt?.toISOString() ?? '',
            timeZone: showTimezone(booking.eventSession?.screen, booking.event?.venue) ?? '',
          },
        });
      }
    });
    await this.audit.record({
      actorUserId: user.id,
      organizationId: refund.organizationId,
      action: settledStatus === RefundStatus.COMPLETED ? 'REFUND_COMPLETED' : 'REFUND_PROCESSING',
      entityType: 'Refund',
      entityId: refundId,
      metadata: { amountMinor: refund.amountMinor, providerRef: providerResult.providerRef },
    });
    if (settledStatus === RefundStatus.COMPLETED) this.metrics.recordRefundCompleted();
    return this.prisma.refund.findUnique({ where: { id: refundId } });
  }

  /**
   * The provider's answer to one refund call, or the refusal to pretend there was one.
   *
   * `known` short-circuits: a retry found this refund already made at the provider, so it is
   * recorded rather than sent. Otherwise the call goes through `RefundProviderCalls`, which sends
   * once and settles a lost answer by asking the provider.
   */
  private async providerAnswer(
    user: RequestUser,
    refund: {
      id: string;
      bookingId: string;
      organizationId: string;
      amountMinor: number;
      reason: string;
      createdAt: Date;
    },
    payment: { provider: string; providerRef: string | null } | null,
    currency: string,
    opts: { trigger?: 'APPROVAL' | 'ADMIN_RETRY'; known?: KnownAnswer },
  ): Promise<KnownAnswer> {
    if (opts.known) return opts.known;
    const outcome: CallOutcome = await this.calls.send({
      refund,
      payment,
      currency,
      actorUserId: user.id,
      trigger: opts.trigger ?? 'APPROVAL',
    });
    if (outcome.kind === 'ANSWERED') return outcome.result;
    throw new AppException(
      ErrorCodes.PAYMENT_PROVIDER_UNAVAILABLE,
      `The payment provider did not answer, and we could not confirm whether it made this refund. It needs a manual check in the provider dashboard. ${outcome.reason}`,
      HttpStatus.BAD_GATEWAY,
      { providerOutcome: 'UNRESOLVED', reason: outcome.reason },
    );
  }

  // ─── Retrying a refund that did not go through ───

  /**
   * Everything `assessRetry` judges, read in one place.
   *
   * The history is this refund's own audit trail, oldest first. Provider refunds the webhook
   * store has seen on this payment are compared with every provider reference any refund on the
   * booking has carried; one that matches none is a refund we do not know about.
   *
   * The provider itself is asked too (`RefundProviderCalls.lookup`, a read): its list of the
   * payment's refunds is what settles a call whose answer was lost.
   */
  private async retryFacts(refundId: string, confirmedNoProviderRefund: boolean) {
    const refund = await this.prisma.refund.findUnique({
      where: { id: refundId },
      include: {
        creditNote: { select: { id: true } },
        providerAttempts: {
          orderBy: { attemptNo: 'desc' },
          take: 1,
          select: { outcome: true, startedAt: true },
        },
      },
    });
    if (!refund)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Refund not found.', HttpStatus.NOT_FOUND);
    const [booking, history, siblings] = await Promise.all([
      this.prisma.booking.findUnique({
        where: { id: refund.bookingId },
        select: {
          id: true,
          paymentMethod: true,
          currency: true,
          tickets: { select: { id: true, status: true } },
          payment: {
            select: {
              amountMinor: true,
              refundedMinor: true,
              provider: true,
              providerRef: true,
              providerPaymentIntentId: true,
            },
          },
        },
      }),
      this.prisma.auditLog.findMany({
        where: { entityType: 'Refund', entityId: refund.id },
        orderBy: { createdAt: 'asc' },
        select: { action: true, metadata: true },
      }),
      this.prisma.refund.findMany({
        where: { bookingId: refund.bookingId, id: { not: refund.id } },
        select: { status: true, amountMinor: true, providerRef: true },
      }),
    ]);
    const entries: RefundHistoryEntry[] = history.map((h) => ({
      action: h.action,
      metadata: (h.metadata as Record<string, unknown> | null) ?? null,
    }));

    const live = new Set(
      (booking?.tickets ?? [])
        .filter((t) => t.status === TicketStatus.ACTIVE || t.status === TicketStatus.CHECKED_IN)
        .map((t) => t.id),
    );

    /*
      Ask the provider, when there is a payment there to ask about. Only for a FAILED refund (the
      only kind a retry acts on), and never for cash or a free booking, which no provider holds.
    */
    let lookup: Reconciliation | null = null;
    if (
      refund.status === RefundStatus.FAILED &&
      refund.amountMinor > 0 &&
      booking?.paymentMethod !== 'CASH' &&
      booking?.payment?.providerRef
    ) {
      lookup = await this.calls.lookup(
        { refund, payment: booking.payment },
        booking.payment.providerRef,
        refund.providerIdempotencyKey,
      );
    }
    const foundRef = lookup?.kind === 'FOUND' ? lookup.record.refundRef : null;

    /*
      An empty lookup is believed only once the last call whose answer was lost is old enough
      to have finished at the provider (`RECHECK_AFTER_MS`). Before that it may still be in
      flight there, unlisted, and a resend could be the second refund. See `refund-provider-call.ts`.
    */
    const last = refund.providerAttempts?.[0];
    const unanswered = last && (last.outcome === 'UNKNOWN' || last.outcome === 'SENT');
    const believeNoneAfter =
      lookup?.kind === 'NONE' && unanswered ? recheckAfter(last.startedAt) : null;
    const tooSoonUntil =
      believeNoneAfter && believeNoneAfter.getTime() > Date.now() ? believeNoneAfter : null;

    // Provider refunds reported on this payment (Razorpay's webhooks name the payment id).
    let unmatched = 0;
    const paymentId = booking?.payment?.providerPaymentIntentId;
    if (paymentId) {
      const seen = await this.prisma.webhookEvent.findMany({
        where: {
          eventType: { in: ['refund.created', 'refund.processed'] },
          payload: { path: ['object', 'refund', 'entity', 'payment_id'], equals: paymentId },
        },
        select: { payload: true },
        take: 200,
      });
      const known = new Set([
        ...providerRefsOf(entries, refund.providerRef),
        ...siblings.map((r) => r.providerRef).filter((r): r is string => !!r),
        // The provider's own lookup matched this one to our key: it is accounted for.
        ...(foundRef ? [foundRef] : []),
      ]);
      const ids = new Set(
        seen
          .map((w) => {
            const id = (w.payload as { object?: { refund?: { entity?: { id?: unknown } } } } | null)
              ?.object?.refund?.entity?.id;
            return typeof id === 'string' ? id : null;
          })
          .filter((id): id is string => !!id),
      );
      unmatched = [...ids].filter((id) => !known.has(id)).length;
    }

    const facts: RetryFacts = {
      status: refund.status,
      amountMinor: refund.amountMinor,
      history: entries,
      hasCreditNote: !!refund.creditNote,
      ticketsLive: refund.ticketIds.every((id) => live.has(id)),
      bookingExists: !!booking,
      paidInCash: booking?.paymentMethod === 'CASH',
      payment: booking?.payment
        ? { amountMinor: booking.payment.amountMinor, refundedMinor: booking.payment.refundedMinor }
        : null,
      otherRefunds: siblings.map((r) => ({ status: r.status, amountMinor: r.amountMinor })),
      unmatchedProviderRefunds: unmatched,
      confirmedNoProviderRefund,
      providerLookup: lookup ? lookupFact(lookup) : null,
      manualReviewReason: refund.manualReviewReason,
      noneBelievableAfter: tooSoonUntil,
    };
    return { refund, booking, facts };
  }

  /** What a retry of this refund would do, or why it cannot be done. Reads only. */
  async retryCheck(refundId: string) {
    const { facts } = await this.retryFacts(refundId, false);
    return assessRetry(facts);
  }

  /**
   * Send a FAILED refund to the payment provider again. Platform staff with REFUND_APPROVE only.
   *
   * ── WHY IT CANNOT PAY TWICE ───────────────────────────────────────────────────────
   *   · The provider is asked FIRST. If its list of the payment's refunds holds one made with
   *     this refund's key, that refund is recorded and nothing is sent. If it shows no refund,
   *     the refund is sent with the SAME key the lost call carried, so Stripe returns the first
   *     refund rather than making a second (Razorpay refuses a reused receipt). An empty answer
   *     counts only once the lost call is old enough to have finished there (TOO_SOON before
   *     that, whatever the admin confirms). Only when the provider cannot be asked does the
   *     admin have to confirm the dashboard shows no refund.
   *   · `assessRetry` refuses whenever the money may already have moved in a way nothing here
   *     matches: a provider refund on this payment that no row accounts for stops it outright.
   *   · The claim FAILED -> PROCESSING is atomic, so of two clicks (or two admins) one wins and
   *     the other is refused before the provider is called. The marker that a provider call is
   *     about to happen is written in the SAME transaction as the claim, so a crash mid-call
   *     leaves this refund reading "answer unknown", never "refused". Each call then writes its
   *     own attempt row under `@@unique([refundId, attemptNo])` before it is sent.
   *   · A refund the provider accepted and then failed has already returned its tickets, so only
   *     the provider leg is repeated (`resendAccepted`); everything else goes through
   *     `payClaimed`, the code an approval uses.
   *
   * Never throws for the provider's answer: the admin is shown what came back, and the
   * outcome is on the refund's own history.
   */
  async retry(user: RequestUser, refundId: string, opts: { confirmedNoProviderRefund?: boolean }) {
    const confirmed = opts.confirmedNoProviderRefund === true;
    const { refund, booking, facts } = await this.retryFacts(refundId, confirmed);
    await this.assertMayApproveAsStaff(user, refund);

    const assessment = assessRetry(facts);
    if (!assessment.allowed) {
      await this.audit.record({
        actorUserId: user.id,
        organizationId: refund.organizationId,
        action: 'REFUND_RETRY_REFUSED',
        entityType: 'Refund',
        entityId: refund.id,
        metadata: { refusal: assessment.refusal },
      });
      throw new AppException(ErrorCodes.CONFLICT, assessment.message, HttpStatus.CONFLICT, {
        refusal: assessment.refusal,
        needsConfirmation: assessment.needsConfirmation,
      });
    }

    const lookup = facts.providerLookup;
    const known: KnownAnswer | undefined =
      assessment.action === 'RECORD_PROVIDER_REFUND' && lookup?.providerRef && lookup.status
        ? { providerRef: lookup.providerRef, status: lookup.status }
        : undefined;

    const claimed = await this.prisma.$transaction(async (tx) => {
      const claim = await tx.refund.updateMany({
        where: { id: refund.id, status: RefundStatus.FAILED },
        data: { status: RefundStatus.PROCESSING, processedByUserId: user.id },
      });
      if (claim.count !== 1) return false;
      // Written here, not through AuditService (which swallows its errors): see `lastAnswerOf`.
      await tx.auditLog.create({
        data: {
          actorUserId: user.id,
          organizationId: refund.organizationId,
          action: 'REFUND_RETRY_STARTED',
          entityType: 'Refund',
          entityId: refund.id,
          metadata: {
            stage: assessment.stage,
            action: assessment.action,
            providerLookup: lookup?.kind ?? null,
            amountMinor: refund.amountMinor,
            previousProviderRef: refund.providerRef,
            confirmedNoProviderRefund: confirmed,
          },
        },
      });
      return true;
    });
    if (!claimed) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'This refund is already being tried again.',
        HttpStatus.CONFLICT,
      );
    }

    let outcome: 'COMPLETED' | 'PROCESSING' | 'FAILED' | 'NEEDS_REVIEW' | 'ERROR';
    let message: string | null = null;
    try {
      if (assessment.stage === 'TICKETS_RETURNED' && booking) {
        await this.resendAccepted(user, refund, booking, known);
      } else {
        await this.payClaimed(user, refund, { trigger: 'ADMIN_RETRY', known });
      }
      const row = await this.prisma.refund.findUnique({ where: { id: refund.id } });
      outcome = row?.status === RefundStatus.COMPLETED ? 'COMPLETED' : 'PROCESSING';
    } catch (err) {
      const said =
        err instanceof AppException
          ? (err.details as { providerOutcome?: string } | undefined)?.providerOutcome
          : undefined;
      outcome = said === 'REFUSED' ? 'FAILED' : said === 'UNRESOLVED' ? 'NEEDS_REVIEW' : 'ERROR';
      message = err instanceof Error ? err.message : String(err);
      // Every path that throws marks the refund FAILED; make sure nothing is left claimed.
      await this.prisma.refund
        .updateMany({
          where: { id: refund.id, status: RefundStatus.PROCESSING },
          data: { status: RefundStatus.FAILED },
        })
        .catch(() => undefined);
    }

    const after = await this.prisma.refund.findUnique({ where: { id: refund.id } });
    await this.audit.record({
      actorUserId: user.id,
      organizationId: refund.organizationId,
      action: 'REFUND_RETRY_RESULT',
      entityType: 'Refund',
      entityId: refund.id,
      metadata: {
        outcome,
        recorded: !!known,
        providerRef: after?.providerRef ?? null,
        ...(message ? { message: message.slice(0, 300) } : {}),
      },
    });
    return {
      outcome,
      message,
      providerRef: after?.providerRef ?? null,
      // True when the provider already had it: recorded, and no money call was made.
      recorded: !!known,
      refund: after,
    };
  }

  /**
   * The provider leg only, for a refund whose tickets went back when the provider first
   * accepted it and which the provider failed afterwards. The credit note and the customer's
   * notice were issued then too; only the money is outstanding.
   */
  private async resendAccepted(
    user: RequestUser,
    refund: {
      id: string;
      bookingId: string;
      organizationId: string;
      amountMinor: number;
      reason: string;
      createdAt: Date;
    },
    booking: {
      currency: string;
      payment: { provider: string; providerRef: string | null } | null;
    },
    known?: KnownAnswer,
  ) {
    let result: KnownAnswer;
    try {
      result = await this.providerAnswer(user, refund, booking.payment, booking.currency, {
        trigger: 'ADMIN_RETRY',
        known,
      });
    } catch (err) {
      await this.prisma.refund
        .update({ where: { id: refund.id }, data: { status: RefundStatus.FAILED } })
        .catch(() => undefined);
      throw err;
    }
    if (result.status === 'FAILED') {
      await this.prisma.refund.update({
        where: { id: refund.id },
        data: { status: RefundStatus.FAILED, providerRef: result.providerRef, ...SETTLED_REVIEW },
      });
      await this.audit.record({
        actorUserId: user.id,
        organizationId: refund.organizationId,
        action: 'REFUND_FAILED',
        entityType: 'Refund',
        entityId: refund.id,
        metadata: { amountMinor: refund.amountMinor, providerRef: result.providerRef },
      });
      throw new AppException(
        ErrorCodes.PAYMENT_PROVIDER_UNAVAILABLE,
        'The payment provider refused this refund again.',
        HttpStatus.BAD_GATEWAY,
        { providerOutcome: 'REFUSED', providerRef: result.providerRef },
      );
    }
    // Pending stays PROCESSING until Razorpay's webhook settles it, exactly as in `payClaimed`.
    const settled =
      result.status === 'PROCESSING' ? RefundStatus.PROCESSING : RefundStatus.COMPLETED;
    await this.prisma.refund.update({
      where: { id: refund.id },
      data: {
        status: settled,
        processedByUserId: user.id,
        providerRef: result.providerRef,
        ...SETTLED_REVIEW,
      },
    });
    await this.audit.record({
      actorUserId: user.id,
      organizationId: refund.organizationId,
      action: settled === RefundStatus.COMPLETED ? 'REFUND_COMPLETED' : 'REFUND_PROCESSING',
      entityType: 'Refund',
      entityId: refund.id,
      metadata: { amountMinor: refund.amountMinor, providerRef: result.providerRef },
    });
    if (settled === RefundStatus.COMPLETED) this.metrics.recordRefundCompleted();
  }
}

/** A provider's answer about one refund, as the rest of the refund code reads it. */
type KnownAnswer = { providerRef: string; status: 'COMPLETED' | 'PROCESSING' | 'FAILED' };

/** A settled refund (paid, accepted or refused) is no longer waiting for a person. */
const SETTLED_REVIEW = { manualReviewReason: null, manualReviewAt: null };

/** The provider lookup, in the plain shape `assessRetry` judges and the console shows. */
function lookupFact(r: Reconciliation): ProviderLookupFact {
  switch (r.kind) {
    case 'FOUND':
    case 'REFUSED':
      return {
        kind: r.kind,
        providerRef: r.record.refundRef,
        status: r.record.status,
        amountMinor: r.record.amountMinor,
      };
    case 'NONE':
      return { kind: 'NONE' };
    default:
      return { kind: r.kind, reason: r.reason };
  }
}
