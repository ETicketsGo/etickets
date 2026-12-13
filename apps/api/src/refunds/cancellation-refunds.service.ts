import { Injectable, Logger, Optional } from '@nestjs/common';
import { BookingStatus, RefundStatus, SessionStatus } from '@eticketsgo/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { RefundsService } from './refunds.service';
import { CashReturnsService } from './cash-returns.service';
import { CancellationCostService } from './cancellation-cost.service';
import { OpsAlertService } from '../ops/alerts/ops-alert.service';

/** How long a cancellation refund may wait unpaid before an admin is alerted. */
export const STALE_CANCELLATION_REFUND_MS = 48 * 60 * 60 * 1000;

/**
 * Every paid booking on a cancelled show gets a refund opened for it. Without exception.
 *
 * ── THE BEHAVIOUR THIS REPLACES ────────────────────────────────────────────────────
 * `cancelShow` returned a `bookingsRequiringRefund` list and did nothing with it. The list
 * was correct and nothing consumed it, so whether a paying customer got their money back
 * depended on a human reading an API response and remembering to act. Nothing recorded that
 * the obligation existed, nothing chased it, and nothing would ever have noticed it being
 * missed. A buyer whose show was cancelled could wait indefinitely and no screen anywhere
 * would have shown them as owed.
 *
 * ── WHY A BATCH AND A SWEEP, RATHER THAN A LOOP IN THE CANCELLATION ────────────────
 * Same shape as the cancellation notification fan-out next door, and for the same reasons.
 * A cancelled multiplex screen is hundreds of bookings and a festival headliner thousands.
 * Doing them inside the cancelling request would make the organizer wait on it, and one
 * failure would roll back - or worse, appear to roll back - a cancellation that has already
 * been announced.
 *
 * So the handler opens a bounded batch quickly, and **the sweep is the guarantee**. The sweep
 * asks the data the only question that matters - which paid bookings on a cancelled show have
 * no refund yet - so it is correct however the batch failed, whether the event handler threw,
 * the outbox was off, or the process died between the commit and the dispatch.
 *
 * ── WHAT IT DOES NOT DO ────────────────────────────────────────────────────────────
 * It does not move money. Each booking gets a REQUESTED refund in the same queue a buyer's
 * own request lands in, for an authorised human to approve: the organization's owner on the
 * event's Refunds page, OR an admin holding REFUND_APPROVE in the admin console (Refunds), so a
 * buyer's 100% never depends on the organizer acting. The organizer may not REJECT one
 * (`RefundsService.process`), and a refund still unpaid 48 hours after it was opened alerts the
 * admins (`alertStale`, CANCELLATION_REFUND_STALE) every day until it is paid. `BOOKING_REFUND_POLICY_MODE` is
 * MANUAL_ONLY and the money automation is production-forbidden, so paying people from a
 * background sweep would route around a control that exists on purpose. What this guarantees
 * is that the obligation is RECORDED, visible to the buyer, the organizer and the operator,
 * and impossible to lose.
 */
@Injectable()
export class CancellationRefundsService {
  private readonly logger = new Logger('Refunds');

  /** Bookings whose money is still ours to give back. */
  static readonly OWED_STATUSES = [
    BookingStatus.CONFIRMED,
    BookingStatus.PARTIALLY_REFUNDED,
  ] as const;

  /**
   * How many bookings one pass opens refunds for.
   *
   * Bounded because a handler runs under a timeout and a sweep should leave the database
   * usable for everybody else. Whatever is left is picked up by the next pass; the sweep's
   * correctness does not depend on finishing in one.
   */
  static readonly BATCH = 50;

  /**
   * Refunds still on their way: while one is open, the booking waits for it rather than get a
   * second refund racing it. Completed, rejected and plain failed refunds do not stand in the way.
   */
  static readonly IN_FLIGHT_STATUSES = [
    RefundStatus.REQUESTED,
    RefundStatus.APPROVED,
    RefundStatus.PROCESSING,
  ] as const;

  /**
   * A paid booking on a cancelled show that is still owed its cancellation refund: no
   * cancellation refund opened for it yet (of any status: one an admin rejected is a person's
   * decision, not re-argued every pass), and no refund of the buyer's own still in flight.
   *
   * It used to be "no refund of any kind", so a booking with ANY earlier refund row never got one:
   * a buyer who had returned 1 of 3 tickets never got the other 2 back, and one whose own request
   * the organizer had rejected got nothing at all. The amount is not decided here: the refund path
   * returns what is still owed (`totalMinor` less what earlier refunds already cover).
   */
  static readonly OWED_REFUND_FILTER = {
    none: {
      OR: [
        { sessionCancelled: true },
        { status: { in: [...CancellationRefundsService.IN_FLIGHT_STATUSES] } },
      ],
    },
  };

  constructor(
    private readonly prisma: PrismaService,
    private readonly refunds: RefundsService,
    private readonly cash: CashReturnsService,
    /** Optional so every spec that builds this service with three arguments is unchanged. */
    @Optional() private readonly costs?: CancellationCostService,
    @Optional() private readonly alerts?: OpsAlertService,
  ) {}

  /**
   * Open refunds for one cancelled show.
   *
   * Returns what it did and what is left, so a caller can log progress without holding the
   * whole audience in memory.
   */
  async openFor(
    sessionId: string,
    opts: { batchSize?: number; reason?: string } = {},
  ): Promise<{ opened: number; skipped: number; failed: number; remaining: number }> {
    const session = await this.prisma.eventSession.findUnique({
      where: { id: sessionId },
      select: { id: true, status: true },
    });
    /*
      A session that is not cancelled must never have refunds opened against it. The event
      could be redelivered after somebody reinstated the show, and this is the check that
      makes that harmless rather than expensive.
    */
    if (!session || session.status !== SessionStatus.CANCELLED) {
      return { opened: 0, skipped: 0, failed: 0, remaining: 0 };
    }

    /*
      Cash first. The refund path refuses a cash booking (its money never passed through a
      provider), so without this it was skipped on every pass and left CONFIRMED, its tickets
      live, for a show that is not happening. It is voided here instead and the cash is owed
      back at the counter (CashReturnsService), which also takes it out of the list below.
    */
    await this.cash.cancelForCancelledSession(sessionId);

    const owed = await this.owedBookings(
      sessionId,
      opts.batchSize ?? CancellationRefundsService.BATCH,
    );
    const reason = opts.reason ?? 'The organiser cancelled this show.';

    let opened = 0;
    let skipped = 0;
    let failed = 0;
    for (const booking of owed) {
      try {
        await this.refunds.openForCancelledSession(booking.id, reason);
        opened += 1;
      } catch (err) {
        /*
          One booking's refusal must not stop the rest.

          Several refusals are CORRECT and expected here: a cash booking cannot be refunded
          online, and a booking that already has an open refund is left alone. Those are
          skips, not failures - counting them as failures would make a healthy sweep look
          broken forever, because they never stop being true.
        */
        const message = err instanceof Error ? err.message : String(err);
        if (this.isExpectedRefusal(message)) {
          skipped += 1;
        } else {
          failed += 1;
          this.logger.error(
            `cancellation refund for booking ${booking.id} (show ${sessionId}) failed: ${message}`,
          );
        }
      }
    }

    const remaining = await this.remaining(sessionId);
    return { opened, skipped, failed, remaining };
  }

  /**
   * The guarantee. Finds cancelled shows that still owe somebody a refund, and opens a
   * bounded number of them.
   *
   * Asks the data rather than a queue, so it is right regardless of what failed earlier.
   */
  async sweep(
    opts: { batchSize?: number; maxSessions?: number; lookbackDays?: number } = {},
  ): Promise<{ sessions: number; opened: number; skipped: number; failed: number }> {
    const lookbackDays = opts.lookbackDays ?? 90;
    const since = new Date(Date.now() - lookbackDays * 24 * 60 * 60 * 1000);

    /*
      Cash sales already voided whose receipt still stands (voided before credit notes were
      issued for them, or by a pass that failed part-way). Their shows owe nobody a refund, so
      the selection below never revisits them; this is the one pass that does. No refund is
      opened by it.
    */
    await this.cash.reverseUnreversed({ since }).catch((err: unknown) => {
      this.logger.error(`cash receipt reversal pass failed: ${(err as Error)?.message}`);
    });

    /*
      Cancelled recently, and with somebody still owed.

      Bounded by a lookback for the reason every sweep is: an unbounded scan over every
      cancelled show this platform has ever had grows until it times out, and a sweep that
      times out is an outage that looks like silence. Ninety days is far longer than a refund
      should take and short enough to stay cheap.
    */
    const sessions = await this.prisma.eventSession.findMany({
      where: {
        status: SessionStatus.CANCELLED,
        updatedAt: { gte: since },
        bookings: {
          some: {
            status: { in: [...CancellationRefundsService.OWED_STATUSES] },
            refunds: CancellationRefundsService.OWED_REFUND_FILTER,
          },
        },
      },
      select: { id: true },
      orderBy: { updatedAt: 'asc' },
      take: opts.maxSessions ?? 10,
    });

    let opened = 0;
    let skipped = 0;
    let failed = 0;
    for (const session of sessions) {
      const r = await this.openFor(session.id, { batchSize: opts.batchSize });
      opened += r.opened;
      skipped += r.skipped;
      failed += r.failed;
    }

    if (opened > 0 || failed > 0) {
      this.logger.warn(
        `cancellation refunds: opened ${opened}, skipped ${skipped}, failed ${failed} ` +
          `across ${sessions.length} cancelled show(s)`,
      );
    }

    /*
      The organizer's processing cost on refunds of THEIR cancellations that have completed since
      the last pass (`CancellationCostService`). Same sweep, because it is the same obligation one
      step later; its own failure must not fail the refund sweep above.
    */
    await this.costs?.sweep().catch((err: unknown) => {
      this.logger.error(`cancellation processing cost pass failed: ${(err as Error)?.message}`);
    });
    await this.alertStale().catch((err: unknown) => {
      this.logger.error(`stale cancellation refund check failed: ${(err as Error)?.message}`);
    });
    return { sessions: sessions.length, opened, skipped, failed };
  }

  /**
   * Buyers of a cancelled show still without their money 48 hours on: a refund on the booking
   * requested and waiting for an approval, stuck in processing, or failed; or a paid booking on a
   * show cancelled two days ago with no refund opened at all (a sweep that keeps failing on it).
   * One alert (a fixed key, throttled to
   * a day) naming how many and the oldest, so an admin approves or retries them in the console.
   * Returns how many are stale; 0 sends nothing.
   */
  async alertStale(now = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - STALE_CANCELLATION_REFUND_MS);
    // Any refund of a booking on a cancelled show - the cancellation's own, or a buyer's own one
    // the cancellation is waiting behind - still unpaid two days after it was opened.
    const where = {
      status: { in: [RefundStatus.REQUESTED, RefundStatus.PROCESSING, RefundStatus.FAILED] },
      createdAt: { lt: cutoff },
      OR: [
        { sessionCancelled: true },
        { booking: { eventSession: { status: SessionStatus.CANCELLED } } },
      ],
    };
    const [refunds, owed, oldest] = await Promise.all([
      this.prisma.refund.count({ where }),
      // And bookings on a show cancelled two days ago that still have no refund opened at all.
      this.prisma.booking.count({
        where: {
          status: { in: [...CancellationRefundsService.OWED_STATUSES] },
          paymentMethod: { not: 'CASH' },
          refunds: CancellationRefundsService.OWED_REFUND_FILTER,
          eventSession: {
            status: SessionStatus.CANCELLED,
            OR: [{ cancelledAt: { lt: cutoff } }, { cancelledAt: null, updatedAt: { lt: cutoff } }],
          },
        },
      }),
      this.prisma.refund.findFirst({
        where,
        orderBy: { createdAt: 'asc' },
        select: { id: true, status: true, createdAt: true, organizationId: true },
      }),
    ]);
    const count = refunds + owed;
    if (count === 0) return 0;
    const hours = oldest
      ? Math.floor((now.getTime() - oldest.createdAt.getTime()) / 3_600_000)
      : null;
    void this.alerts?.notify({
      kind: 'CANCELLATION_REFUND_STALE',
      key: 'cancellation-refunds-stale',
      summary: `${count} booking(s) on cancelled shows are still not refunded after 48 hours`,
      facts: {
        count,
        unpaidRefunds: refunds,
        bookingsWithNoRefund: owed,
        oldestRefundId: oldest?.id ?? 'none',
        oldestStatus: oldest?.status ?? 'none',
        oldestWaitingHours: hours ?? 'n/a',
        effect: 'The buyers of a cancelled show have not had their money back yet.',
      },
      where:
        'Admin console, Refunds & disputes > Refunds (REFUND_APPROVE, recent MFA): approve the ' +
        'requested ones, retry the failed ones. A booking with no refund at all is opened by the ' +
        'next sweep, or its show needs looking at. A buyer gets 100% back in every cancellation.',
    });
    return count;
  }

  /** Paid bookings on this show still owed their cancellation refund (`OWED_REFUND_FILTER`). */
  private async owedBookings(sessionId: string, take: number) {
    return this.prisma.booking.findMany({
      where: {
        eventSessionId: sessionId,
        status: { in: [...CancellationRefundsService.OWED_STATUSES] },
        // See OWED_REFUND_FILTER: a rejected CANCELLATION refund is a person's decision and is
        // not re-opened; a buyer's own earlier refund, completed or rejected, does not hide it.
        refunds: CancellationRefundsService.OWED_REFUND_FILTER,
      },
      select: { id: true },
      take,
      orderBy: { createdAt: 'asc' },
    });
  }

  private async remaining(sessionId: string): Promise<number> {
    return this.prisma.booking.count({
      where: {
        eventSessionId: sessionId,
        status: { in: [...CancellationRefundsService.OWED_STATUSES] },
        refunds: CancellationRefundsService.OWED_REFUND_FILTER,
      },
    });
  }

  /**
   * Refusals that mean "correctly not refunded here", rather than "something went wrong".
   *
   * Matched on the message because that is what the refund path raises, and because the
   * alternative - adding error codes to a certified money path for a sweep's benefit - is a
   * larger change than this is worth.
   */
  private isExpectedRefusal(message: string): boolean {
    return (
      /paid in cash/i.test(message) ||
      /already has an open refund|already requested|in progress/i.test(message) ||
      /not eligible/i.test(message) ||
      // Every remaining ticket is already covered (e.g. by a refund held for manual review).
      /no refundable tickets/i.test(message)
    );
  }
}
