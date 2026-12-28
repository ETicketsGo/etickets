import { Injectable } from '@nestjs/common';
import {
  BookingStatus,
  EventStatus,
  MARKETS,
  OrganizationStatus,
  RefundStatus,
  Role,
  TicketStatus,
  currencyForCountry,
  emptyOutcomeCounts,
  venueZone,
  type PaymentOutcome,
} from '@eticketsgo/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import {
  PAYMENT_OUTCOME_FACTS,
  PAYMENT_OUTCOME_FACTS_GROUP,
  tallyPaymentOutcomes,
  type PaymentOutcomeFactRow,
} from '../payments/reporting/payment-outcome.query';
import { OrgAccessService } from '../tenancy/org-access.service';
import type { RequestUser } from '../common/decorators';
import { toCsv } from '../common/csv';

/**
 * The calendar day (YYYY-MM-DD) an instant falls on in `zone`.
 *
 * Sales are grouped by the day the ORGANIZER lived it, which is the venue's day: a sale at
 * 11:26 pm in Mumbai is 17:56 UTC the same day, but one at 1:00 am in Mumbai is still the
 * previous day in UTC. Bucketing by UTC days put such sales on the wrong date.
 */
export function dayInZone(at: Date, zone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function safeZone(zone: string | null | undefined): string {
  if (!zone) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: zone });
    return zone;
  } catch {
    return 'UTC';
  }
}

@Injectable()
export class ReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: OrgAccessService,
  ) {}

  /**
   * The currency an event sells in, for its organizer reports.
   *
   * Report totals are bare minor units; without a currency the console formatted them as
   * rupees, so a USD event's sales read "₹". Ticket types are created in the venue's
   * currency, so the first one names the event's. An event with none has sold nothing, and
   * its zeros read the same in any currency.
   */
  private async eventCurrency(eventId: string): Promise<string> {
    const first = await this.prisma.ticketType.findFirst({
      where: { eventSession: { eventId } },
      orderBy: { createdAt: 'asc' },
      select: { currency: true },
    });
    return first?.currency ?? 'INR';
  }

  /** Organizer report for a single event (section 18). */
  async organizerEventReport(user: RequestUser, eventId: string) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      include: {
        venue: { select: { timezone: true, country: true } },
        sessions: {
          take: 1,
          orderBy: { startsAt: 'asc' },
          select: { screen: { select: { cinema: { select: { timezone: true } } } } },
        },
      },
    });
    if (!event) return null;
    // This report exposes gross/net revenue, fees and refunds — financial data.
    // Restrict to org owners/managers; CHECKIN_STAFF, other members and platform staff who are
    // not members must not read the money here.
    await this.access.assertMember(user, event.organizationId, [
      Role.ORGANIZER_OWNER,
      Role.ORGANIZER_MANAGER,
    ]);

    const paidWhere = { eventId, confirmedAt: { not: null } };
    const money = await this.prisma.booking.aggregate({
      where: paidWhere,
      _sum: {
        subtotalMinor: true,
        bookingFeeMinor: true,
        paymentFeeMinor: true,
        organizerFeeMinor: true,
      },
    });
    const refundAgg = await this.prisma.refund.aggregate({
      where: { booking: { eventId }, status: RefundStatus.COMPLETED },
      _sum: { amountMinor: true },
    });

    const [ticketsSold, checkInCount, inventory, salesByType, salesByDayRaw] = await Promise.all([
      this.prisma.ticket.count({
        where: {
          eventSession: { eventId },
          status: { in: [TicketStatus.ACTIVE, TicketStatus.CHECKED_IN] },
        },
      }),
      this.prisma.ticket.count({
        where: { eventSession: { eventId }, status: TicketStatus.CHECKED_IN },
      }),
      this.prisma.ticketInventory.aggregate({
        where: { ticketType: { eventSession: { eventId } } },
        _sum: { quantityTotal: true, quantitySold: true },
      }),
      this.prisma.bookingItem.groupBy({
        by: ['ticketTypeId'],
        // Ticket lines only; add-on/bundle lines (v1.3) are reported separately.
        where: { ticketTypeId: { not: null }, booking: paidWhere },
        _sum: { quantity: true, lineTotalMinor: true },
      }),
      // Bucketed in code, not SQL, so the day is the venue's day (see dayInZone).
      this.prisma.booking.findMany({
        where: paidWhere,
        select: { confirmedAt: true, subtotalMinor: true },
      }),
    ]);

    const zone = safeZone(
      event.sessions[0]?.screen?.cinema?.timezone ??
        venueZone(event.venue?.timezone, event.venue?.country),
    );
    const dayBuckets = new Map<string, { bookings: number; grossMinor: number }>();
    for (const b of salesByDayRaw) {
      if (!b.confirmedAt) continue;
      const key = dayInZone(b.confirmedAt, zone);
      const bucket = dayBuckets.get(key) ?? { bookings: 0, grossMinor: 0 };
      bucket.bookings += 1;
      bucket.grossMinor += b.subtotalMinor;
      dayBuckets.set(key, bucket);
    }

    const typeNames = await this.prisma.ticketType.findMany({
      where: { id: { in: salesByType.map((s) => s.ticketTypeId).filter((x): x is string => !!x) } },
      select: { id: true, name: true },
    });
    const nameById = new Map(typeNames.map((t) => [t.id, t.name]));

    const gross = money._sum.subtotalMinor ?? 0;
    const bookingFees = money._sum.bookingFeeMinor ?? 0;
    const paymentFees = money._sum.paymentFeeMinor ?? 0;
    const organizerFees = money._sum.organizerFeeMinor ?? 0;
    const refunds = refundAgg._sum.amountMinor ?? 0;
    const totalStock = inventory._sum.quantityTotal ?? 0;
    const sold = inventory._sum.quantitySold ?? 0;
    const currency = await this.eventCurrency(eventId);

    return {
      event: { id: event.id, title: event.title, status: event.status },
      currency,
      grossTicketSalesMinor: gross,
      bookingFeesMinor: bookingFees,
      paymentFeesMinor: paymentFees,
      refundsMinor: refunds,
      netOrganizerRevenueMinor: gross - organizerFees - refunds,
      ticketsSold,
      ticketsRemaining: Math.max(0, totalStock - sold),
      checkInCount,
      salesByTicketType: salesByType.map((s) => ({
        ticketType: (s.ticketTypeId && nameById.get(s.ticketTypeId)) || s.ticketTypeId || 'Unknown',
        quantity: s._sum.quantity ?? 0,
        grossMinor: s._sum.lineTotalMinor ?? 0,
      })),
      salesByDay: [...dayBuckets.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([day, v]) => ({ day, bookings: v.bookings, grossMinor: v.grossMinor })),
      /** The zone the days above are in, so a screen can say so. */
      salesDayZone: zone,
    };
  }

  /** CSV form of the organizer event report (summary + sales by ticket type + by day). */
  async organizerEventReportCsv(user: RequestUser, eventId: string): Promise<string | null> {
    const r = await this.organizerEventReport(user, eventId);
    if (!r) return null;
    const summary = toCsv(
      ['metric', 'value'],
      [
        ['Event', r.event.title],
        ['Gross ticket sales (minor)', r.grossTicketSalesMinor],
        ['Booking fees (minor)', r.bookingFeesMinor],
        ['Payment fees (minor)', r.paymentFeesMinor],
        ['Refunds (minor)', r.refundsMinor],
        ['Net organizer revenue (minor)', r.netOrganizerRevenueMinor],
        ['Tickets sold', r.ticketsSold],
        ['Tickets remaining', r.ticketsRemaining],
        ['Checked in', r.checkInCount],
      ],
    );
    const byType = toCsv(
      ['ticketType', 'quantity', 'grossMinor'],
      r.salesByTicketType.map((s) => [s.ticketType, s.quantity, s.grossMinor]),
    );
    const byDay = toCsv(
      ['day', 'bookings', 'grossMinor'],
      r.salesByDay.map((s) => [s.day, s.bookings, s.grossMinor]),
    );
    return `Summary\r\n${summary}\r\n\r\nSales by ticket type\r\n${byType}\r\n\r\nSales by day\r\n${byDay}\r\n`;
  }

  /**
   * Commerce report for an event (v1.3 WS7): add-on revenue by type, top add-ons,
   * bundle performance, plus parking / donation / merchandise headlines. Derived
   * from confirmed-booking line items — standalone add-on lines (kind ADDON) drive
   * the add-on figures; bundle component lines (kind BUNDLE) drive bundle figures.
   */
  async organizerCommerceReport(user: RequestUser, eventId: string) {
    const event = await this.prisma.event.findUnique({ where: { id: eventId } });
    if (!event) return null;
    await this.access.assertMember(user, event.organizationId, [
      Role.ORGANIZER_OWNER,
      Role.ORGANIZER_MANAGER,
    ]);

    const paidBooking = { eventId, confirmedAt: { not: null } };
    // Aggregate in SQL grouped by add-on / bundle (cardinality = distinct products,
    // bounded), not per line item, so a huge event never loads every row into memory.
    const [addOnGroups, bundleGroups] = await Promise.all([
      this.prisma.bookingItem.groupBy({
        by: ['addOnId'],
        where: { kind: 'ADDON', addOnId: { not: null }, booking: paidBooking },
        _sum: { quantity: true, lineTotalMinor: true },
      }),
      this.prisma.bookingItem.groupBy({
        by: ['bundleId'],
        where: { kind: 'BUNDLE', bundleId: { not: null }, booking: paidBooking },
        _sum: { quantity: true, lineTotalMinor: true },
      }),
    ]);

    const addOnIds = addOnGroups.map((g) => g.addOnId).filter((x): x is string => !!x);
    const bundleIds = bundleGroups.map((g) => g.bundleId).filter((x): x is string => !!x);
    const [addOns, bundles] = await Promise.all([
      addOnIds.length
        ? this.prisma.addOn.findMany({
            where: { id: { in: addOnIds } },
            select: { id: true, name: true, type: true },
          })
        : Promise.resolve([]),
      bundleIds.length
        ? this.prisma.bundle.findMany({
            where: { id: { in: bundleIds } },
            select: { id: true, name: true, type: true },
          })
        : Promise.resolve([]),
    ]);
    const addOnMeta = new Map(addOns.map((a) => [a.id, a]));
    const bundleMeta = new Map(bundles.map((b) => [b.id, b]));

    const byType = new Map<string, { quantity: number; grossMinor: number }>();
    const topAddOns: { name: string; type: string; quantity: number; grossMinor: number }[] = [];
    let addOnRevenueMinor = 0;
    for (const g of addOnGroups) {
      const meta = g.addOnId ? addOnMeta.get(g.addOnId) : undefined;
      const type = meta?.type ?? 'UNKNOWN';
      const quantity = g._sum.quantity ?? 0;
      const grossMinor = g._sum.lineTotalMinor ?? 0;
      addOnRevenueMinor += grossMinor;
      const t = byType.get(type) ?? { quantity: 0, grossMinor: 0 };
      t.quantity += quantity;
      t.grossMinor += grossMinor;
      byType.set(type, t);
      topAddOns.push({ name: meta?.name ?? 'Add-on', type, quantity, grossMinor });
    }

    const bundleRows: { name: string; type: string; quantity: number; grossMinor: number }[] = [];
    let bundleRevenueMinor = 0;
    for (const g of bundleGroups) {
      const meta = g.bundleId ? bundleMeta.get(g.bundleId) : undefined;
      const quantity = g._sum.quantity ?? 0;
      const grossMinor = g._sum.lineTotalMinor ?? 0;
      bundleRevenueMinor += grossMinor;
      bundleRows.push({
        name: meta?.name ?? 'Bundle',
        type: meta?.type ?? 'UNKNOWN',
        quantity,
        grossMinor,
      });
    }

    const typeTotal = (type: string) => byType.get(type)?.grossMinor ?? 0;
    const currency = await this.eventCurrency(eventId);

    return {
      event: { id: event.id, title: event.title },
      currency,
      addOnRevenueMinor,
      bundleRevenueMinor,
      donationTotalMinor: typeTotal('DONATION'),
      parkingRevenueMinor: typeTotal('PARKING'),
      merchandiseRevenueMinor: typeTotal('MERCHANDISE'),
      foodBeverageRevenueMinor: typeTotal('FOOD_BEVERAGE'),
      byType: [...byType.entries()]
        .map(([type, v]) => ({ type, ...v }))
        .sort((a, b) => b.grossMinor - a.grossMinor),
      topAddOns: topAddOns.sort((a, b) => b.grossMinor - a.grossMinor).slice(0, 20),
      bundles: bundleRows.sort((a, b) => b.grossMinor - a.grossMinor),
    };
  }

  /** CSV form of the commerce report. */
  async organizerCommerceReportCsv(user: RequestUser, eventId: string): Promise<string | null> {
    const r = await this.organizerCommerceReport(user, eventId);
    if (!r) return null;
    const summary = toCsv(
      ['metric', 'value'],
      [
        ['Event', r.event.title],
        ['Add-on revenue (minor)', r.addOnRevenueMinor],
        ['Bundle revenue (minor)', r.bundleRevenueMinor],
        ['Donations (minor)', r.donationTotalMinor],
        ['Parking (minor)', r.parkingRevenueMinor],
        ['Merchandise (minor)', r.merchandiseRevenueMinor],
        ['Food & beverage (minor)', r.foodBeverageRevenueMinor],
      ],
    );
    const byType = toCsv(
      ['addOnType', 'quantity', 'grossMinor'],
      r.byType.map((t) => [t.type, t.quantity, t.grossMinor]),
    );
    const addOns = toCsv(
      ['addOn', 'type', 'quantity', 'grossMinor'],
      r.topAddOns.map((a) => [a.name, a.type, a.quantity, a.grossMinor]),
    );
    const bundles = toCsv(
      ['bundle', 'type', 'unitsSold', 'grossMinor'],
      r.bundles.map((b) => [b.name, b.type, b.quantity, b.grossMinor]),
    );
    return `Summary\r\n${summary}\r\n\r\nAdd-on revenue by type\r\n${byType}\r\n\r\nTop add-ons\r\n${addOns}\r\n\r\nBundle performance\r\n${bundles}\r\n`;
  }

  /** Platform-wide admin dashboard (section 18). */
  async adminDashboard() {
    /*
      Test events are left out of every figure here (owner, 2026-12-14): the overview showed 65
      bookings when the real business had far fewer. A test event is one an admin marked as
      test (testMarkedAt); its records stay in finance and in the reports that keep them.
    */
    const realEvent = { event: { testMarkedAt: null } } as const;
    const [
      paidByCurrency,
      bookingsByCurrency,
      refundsByCurrency,
      outcomesByCurrency,
      venueCountries,
      totalBookings,
      activeOrganizers,
      publishedEvents,
      upcomingPayouts,
    ] = await Promise.all([
      /*
        ── MONEY IS PER CURRENCY ──────────────────────────────────────────────────────
        Reported from QA: the overview showed "Gross merchandise value ₹11,389.60" — rupees,
        dollars and Canadian dollars added together and printed with a rupee sign. A sum
        across currencies is not an amount of anything. Every money figure is grouped by the
        currency the booking was sold in, and the page shows one market at a time.
      */
      this.prisma.booking.groupBy({
        by: ['currency'],
        where: { confirmedAt: { not: null }, ...realEvent },
        _sum: { totalMinor: true, bookingFeeMinor: true, paymentFeeMinor: true },
        _count: { _all: true },
      }),
      /*
        Every booking, whatever became of it. Reported from QA: the overview showed India
        alone, because a market was listed only once it had taken money — and every US
        checkout had expired, so the United States did not exist on the page. "12 bookings,
        0 paid" is precisely the thing an admin needs to see.
      */
      this.prisma.booking.groupBy({ by: ['currency'], where: realEvent, _count: { _all: true } }),
      // A refund carries no currency of its own; it is in the currency of the booking it returns.
      this.prisma.$queryRaw<{ currency: string; amountMinor: bigint | number | null }[]>`
        SELECT b."currency" AS currency, COALESCE(SUM(r."amountMinor"), 0) AS "amountMinor"
        FROM "Refund" r
        JOIN "Booking" b ON b."id" = r."bookingId"
        JOIN "Event" e ON e."id" = b."eventId"
        WHERE r."status" = 'COMPLETED' AND e."testMarkedAt" IS NULL
        GROUP BY b."currency"`,
      /*
        What became of every payment, by the currency of the booking it was for - the same
        grouping as every other figure here. Grouped by the facts the shared outcome rules read
        and classified in memory, so "payment failures" counts only provider failures: an
        abandoned or cancelled checkout is FAILED in the database (ADR-055) but is not one.
      */
      this.prisma.$queryRaw<(PaymentOutcomeFactRow & { currency: string | null })[]>`
        SELECT b."currency" AS currency, ${PAYMENT_OUTCOME_FACTS}, COUNT(*) AS count
        FROM "Payment" p
        JOIN "Booking" b ON b."id" = p."bookingId"
        JOIN "Event" e ON e."id" = b."eventId"
        WHERE e."testMarkedAt" IS NULL
        GROUP BY b."currency", ${PAYMENT_OUTCOME_FACTS_GROUP}`,
      // Where venues are, so a market being set up is listed before its first booking exists.
      this.prisma.venue.findMany({ distinct: ['country'], select: { country: true } }),
      this.prisma.booking.count({ where: realEvent }),
      this.prisma.organization.count({ where: { status: OrganizationStatus.APPROVED } }),
      this.prisma.event.count({ where: { status: EventStatus.PUBLISHED, testMarkedAt: null } }),
      this.prisma.payout.count({ where: { status: { in: ['PENDING', 'SCHEDULED'] } } }),
    ]);

    // "inr" and "INR" are one market. A blank currency is not a market at all.
    const normalise = (currency: string | null | undefined) =>
      currency?.trim().toUpperCase() || null;
    const tally = <Row>(
      rows: Row[],
      currencyOf: (row: Row) => string | null | undefined,
      // Raw SQL sums and counts arrive as bigint; Prisma's aggregates as number.
      valueOf: (row: Row) => number | bigint | null | undefined,
    ) => {
      const totals = new Map<string, number>();
      for (const row of rows) {
        const currency = normalise(currencyOf(row));
        if (currency) totals.set(currency, (totals.get(currency) ?? 0) + Number(valueOf(row) ?? 0));
      }
      return totals;
    };

    const gmv = tally(
      paidByCurrency,
      (row) => row.currency,
      (row) => row._sum.totalMinor,
    );
    const revenue = tally(
      paidByCurrency,
      (row) => row.currency,
      (row) => (row._sum.bookingFeeMinor ?? 0) + (row._sum.paymentFeeMinor ?? 0),
    );
    const paid = tally(
      paidByCurrency,
      (row) => row.currency,
      (row) => row._count._all,
    );
    const bookings = tally(
      bookingsByCurrency,
      (row) => row.currency,
      (row) => row._count._all,
    );
    const refunds = tally(
      refundsByCurrency,
      (row) => row.currency,
      (row) => row.amountMinor,
    );
    const outcomes = tallyPaymentOutcomes(outcomesByCurrency, (row) => normalise(row.currency));
    // Every payment, blank currency included, as the old platform-wide count was.
    const allOutcomes = tallyPaymentOutcomes(outcomesByCurrency, () => 'ALL').get('ALL');
    const outcomesOf = (currency: string): Record<PaymentOutcome, number> =>
      outcomes.get(currency) ?? emptyOutcomeCounts();

    /*
      ── EVERY MARKET, INCLUDING THE EMPTY ONES ──────────────────────────────────────────
      A market is any currency the platform has sold in, been asked to sell in (a booking of
      any status), refunded in, or has a venue in. A zero is a figure: a market that is
      missing from the page cannot be told apart from one nobody set up.
    */
    const currencies = new Set<string>([
      ...paid.keys(),
      ...bookings.keys(),
      ...refunds.keys(),
      ...venueCountries.flatMap((venue) => normalise(currencyForCountry(venue.country)) ?? []),
    ]);
    const money = [...currencies]
      .map((currency) => ({
        currency,
        // The country a currency is sold from, so the page can say "United States", not "USD".
        country: MARKETS.find((market) => market.currency === currency)?.code ?? null,
        gmvMinor: gmv.get(currency) ?? 0,
        platformRevenueMinor: revenue.get(currency) ?? 0,
        refundVolumeMinor: refunds.get(currency) ?? 0,
        paidBookings: paid.get(currency) ?? 0,
        totalBookings: bookings.get(currency) ?? 0,
        // Provider failures only. Abandoned and cancelled checkouts are in `paymentOutcomes`.
        paymentFailures: outcomesOf(currency).PAYMENT_FAILED,
        paymentOutcomes: outcomesOf(currency),
      }))
      /*
        Markets that have sold something first, biggest first, so the page opens on the figures
        that matter most. The rest follow alphabetically — still listed, never dropped.
      */
      .sort(
        (a, b) =>
          Number(b.paidBookings > 0) - Number(a.paidBookings > 0) ||
          b.gmvMinor - a.gmvMinor ||
          a.currency.localeCompare(b.currency),
      );

    return {
      /** One entry per currency sold in. The only money a screen should show. */
      money,
      /**
       * Sums ACROSS currencies — kept so an older client does not break, and never to be shown:
       * they add rupees to dollars. Use `money`.
       */
      gmvMinor: money.reduce((total, row) => total + row.gmvMinor, 0),
      platformRevenueMinor: money.reduce((total, row) => total + row.platformRevenueMinor, 0),
      totalBookings,
      refundVolumeMinor: money.reduce((total, row) => total + row.refundVolumeMinor, 0),
      activeOrganizers,
      publishedEvents,
      /** Provider failures, every market. Not abandoned or cancelled checkouts. */
      paymentFailures: allOutcomes?.PAYMENT_FAILED ?? 0,
      /** Every payment by what became of it, every market. See `payment-outcome.ts`. */
      paymentOutcomes: allOutcomes ?? emptyOutcomeCounts(),
      upcomingPayouts,
      confirmedBookings: await this.prisma.booking.count({
        where: { status: BookingStatus.CONFIRMED },
      }),
      pendingOrganizers: await this.prisma.organization.count({
        where: { status: OrganizationStatus.PENDING },
      }),
      pendingEvents: await this.prisma.event.count({ where: { status: EventStatus.UNDER_REVIEW } }),
    };
  }
}
