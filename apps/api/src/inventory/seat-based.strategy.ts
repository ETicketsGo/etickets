import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { InventoryStrategyKind } from '@eticketsgo/shared-types';
import { AppException, ErrorCodes } from '../common/errors';
import { availableSeatsByTicketType, canQueryRaw } from './seated-availability';
import {
  availableUnits,
  type InventoryStrategy,
  type PrismaLike,
  type RefundContext,
  type ReserveContext,
  type TicketIssueSpec,
} from './inventory-strategy.interface';
import { freeSeatSet } from '../shows/free-seat';
import { assertWholeRows } from './whole-rows';

/**
 * Seat-based inventory for movies (and any reserved-seating experience). The
 * authoritative per-show seat state lives in `ShowSeat` (one row per
 * session×seat). Availability counters on `TicketInventory` are kept in lock-step
 * purely so existing reporting keeps working; the seat rows are the real guard.
 *
 * Atomicity / double-booking safety: a single conditional UPDATE flips the exact
 * selected seats AVAILABLE→HELD; if the affected row count is less than the
 * number of seats requested, some seat was already taken and the whole booking
 * transaction rolls back. See ADR-013.
 */
@Injectable()
export class SeatBasedInventoryStrategy implements InventoryStrategy {
  readonly kind = InventoryStrategyKind.SEAT_BASED;

  private seatIdsOf(ctx: ReserveContext): string[] {
    return ctx.lines.flatMap((l) => l.seatIds ?? []);
  }

  async reserve(tx: Prisma.TransactionClient, ctx: ReserveContext): Promise<void> {
    const seatIds = this.seatIdsOf(ctx);
    if (ctx.lines.reduce((sum, line) => sum + line.quantity, 0) <= 0) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'Select at least one seat or standing-area ticket.',
        HttpStatus.BAD_REQUEST,
      );
    }
    const possibleZoneIds = ctx.lines
      .filter((line) => !line.seatIds?.length)
      .map((line) => line.ticketTypeId);
    if (seatIds.length === 0 && possibleZoneIds.length === 0) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'Select at least one seat.',
        HttpStatus.BAD_REQUEST,
      );
    }
    const ticketTypes = possibleZoneIds.length
      ? await tx.ticketType.findMany({
          where: { id: { in: possibleZoneIds } },
          select: { id: true, seatZoneId: true },
        })
      : [];
    const zoneByTicketType = new Map(ticketTypes.map((type) => [type.id, type.seatZoneId]));
    const seatLines = ctx.lines.filter((line) => !zoneByTicketType.get(line.ticketTypeId));
    const zoneLines = ctx.lines.filter((line) => zoneByTicketType.get(line.ticketTypeId));
    if (seatIds.length === 0 && zoneLines.length === 0) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'Select at least one seat.',
        HttpStatus.BAD_REQUEST,
      );
    }

    // A box, table or booth is taken whole or not at all.
    if (seatIds.length > 0 && canQueryRaw(tx)) {
      await assertWholeRows(tx, ctx.eventSessionId, seatIds);
    }

    // Atomic, double-book-proof hold: only AVAILABLE seats flip to HELD.
    if (seatIds.length > 0) {
      const affected = await tx.$executeRaw`
        UPDATE "ShowSeat"
        SET "status" = 'HELD',
            "holdBookingId" = ${ctx.bookingId},
            "holdExpiresAt" = ${ctx.holdExpiresAt},
            "version" = "version" + 1,
            "updatedAt" = NOW()
        WHERE "eventSessionId" = ${ctx.eventSessionId}
          AND "seatId" IN (${Prisma.join(seatIds)})
          AND "status" = 'AVAILABLE'
      `;
      if (affected !== seatIds.length) {
        throw new AppException(
          ErrorCodes.BOOKING_INVENTORY_UNAVAILABLE,
          'One or more of the selected seats are no longer available.',
          HttpStatus.CONFLICT,
          { eventSessionId: ctx.eventSessionId },
        );
      }
    }

    // A zone is capacity, not a pile of synthetic seats. The conditional update is the
    // authority and serialises competing buyers on this session's one ShowZone row.
    for (const line of zoneLines) {
      const zoneId = zoneByTicketType.get(line.ticketTypeId)!;
      const affected = await tx.$executeRaw`
        UPDATE "ShowZone"
        SET "held" = "held" + ${line.quantity},
            "version" = "version" + 1,
            "updatedAt" = NOW()
        WHERE "eventSessionId" = ${ctx.eventSessionId}
          AND "zoneId" = ${zoneId}
          AND "capacity" - "sold" - "held" >= ${line.quantity}
      `;
      if (affected !== 1) {
        throw new AppException(
          ErrorCodes.BOOKING_INVENTORY_UNAVAILABLE,
          'There are not that many places left in this area.',
          HttpStatus.CONFLICT,
          { eventSessionId: ctx.eventSessionId, seatZoneId: zoneId },
        );
      }
    }

    // Keep the per-category counters in step (reporting parity).
    for (const line of [...seatLines, ...zoneLines]) {
      await tx.$executeRaw`
        UPDATE "TicketInventory"
        SET "quantityHeld" = "quantityHeld" + ${line.quantity},
            "version" = "version" + 1,
            "updatedAt" = NOW()
        WHERE "ticketTypeId" = ${line.ticketTypeId}
      `;
    }
  }

  /**
   * Self-sufficient from persisted seat state: reads the seats this booking holds
   * (booking items don't store seats), marks them sold, and issues one ticket per
   * seat priced by its category's ticket type for the session.
   */
  async confirm(tx: Prisma.TransactionClient, ctx: ReserveContext): Promise<TicketIssueSpec[]> {
    const held = await tx.showSeat.findMany({
      where: { holdBookingId: ctx.bookingId, status: 'HELD' },
      select: {
        seatId: true,
        seat: {
          select: { label: true, seatCategoryId: true, row: { select: { label: true } } },
        },
      },
    });
    if (held.length > 0) {
      await tx.$executeRaw`
        UPDATE "ShowSeat"
        SET "status" = 'SOLD', "updatedAt" = NOW()
        WHERE "holdBookingId" = ${ctx.bookingId} AND "status" = 'HELD'
      `;
    }

    // Map each seat category to the session's ticket type (its price tier).
    const ticketTypes =
      (await tx.ticketType.findMany({
        where: { eventSessionId: ctx.eventSessionId, seatCategoryId: { not: null } },
        select: { id: true, seatCategoryId: true, seatZoneId: true },
      })) ?? [];
    const ticketTypeByCategory = new Map(
      ticketTypes.map((t) => [t.seatCategoryId as string, t.id]),
    );

    const countByTicketType = new Map<string, number>();
    const specs: TicketIssueSpec[] = [];
    for (const s of held) {
      const ticketTypeId = ticketTypeByCategory.get(s.seat.seatCategoryId);
      if (!ticketTypeId) continue;
      countByTicketType.set(ticketTypeId, (countByTicketType.get(ticketTypeId) ?? 0) + 1);
      specs.push({
        ticketTypeId,
        seatId: s.seatId,
        seatLabel: `${s.seat.row.label}${s.seat.label}`,
      });
    }

    const missingIds = ctx.lines
      .map((line) => line.ticketTypeId)
      .filter((id) => !ticketTypes.some((type) => type.id === id));
    const zoneTicketTypes = missingIds.length
      ? ((await tx.ticketType.findMany({
          where: { id: { in: missingIds }, seatZoneId: { not: null } },
          select: { id: true, seatZoneId: true },
        })) ?? [])
      : ticketTypes.filter((type) => type.seatZoneId);
    const zoneByTicketType = new Map(
      zoneTicketTypes.map((type) => [type.id, type.seatZoneId as string]),
    );
    for (const line of ctx.lines) {
      const zoneId = zoneByTicketType.get(line.ticketTypeId);
      if (!zoneId) continue;
      const affected = await tx.$executeRaw`
        UPDATE "ShowZone"
        SET "held" = "held" - ${line.quantity},
            "sold" = "sold" + ${line.quantity},
            "version" = "version" + 1,
            "updatedAt" = NOW()
        WHERE "eventSessionId" = ${ctx.eventSessionId}
          AND "zoneId" = ${zoneId}
          AND "held" >= ${line.quantity}
      `;
      if (affected !== 1) {
        throw new AppException(
          ErrorCodes.BOOKING_INVENTORY_UNAVAILABLE,
          'The standing-area hold is no longer available.',
          HttpStatus.CONFLICT,
        );
      }
      countByTicketType.set(
        line.ticketTypeId,
        (countByTicketType.get(line.ticketTypeId) ?? 0) + line.quantity,
      );
      for (let index = 0; index < line.quantity; index += 1) {
        specs.push({ ticketTypeId: line.ticketTypeId });
      }
    }

    for (const [ticketTypeId, count] of countByTicketType) {
      await tx.$executeRaw`
        UPDATE "TicketInventory"
        SET "quantityHeld" = GREATEST(0, "quantityHeld" - ${count}),
            "quantitySold" = "quantitySold" + ${count},
            "updatedAt" = NOW()
        WHERE "ticketTypeId" = ${ticketTypeId}
      `;
    }
    return specs;
  }

  async release(tx: Prisma.TransactionClient, ctx: ReserveContext): Promise<void> {
    await tx.$executeRaw`
      UPDATE "ShowSeat"
      SET ${freeSeatSet()}
      WHERE "holdBookingId" = ${ctx.bookingId} AND "status" = 'HELD'
    `;
    const zoneTicketTypes = tx.ticketType
      ? await tx.ticketType.findMany({
          where: {
            id: { in: ctx.lines.map((line) => line.ticketTypeId) },
            seatZoneId: { not: null },
          },
          select: { id: true, seatZoneId: true },
        })
      : [];
    const zoneByTicketType = new Map(
      zoneTicketTypes.map((type) => [type.id, type.seatZoneId as string]),
    );
    for (const line of ctx.lines) {
      const zoneId = zoneByTicketType.get(line.ticketTypeId);
      if (zoneId) {
        await tx.$executeRaw`
          UPDATE "ShowZone"
          SET "held" = GREATEST("held" - ${line.quantity}, 0),
              "version" = "version" + 1,
              "updatedAt" = NOW()
          WHERE "eventSessionId" = ${ctx.eventSessionId} AND "zoneId" = ${zoneId}
        `;
      }
      await tx.$executeRaw`
        UPDATE "TicketInventory"
        SET "quantityHeld" = GREATEST(0, "quantityHeld" - ${line.quantity}), "updatedAt" = NOW()
        WHERE "ticketTypeId" = ${line.ticketTypeId}
      `;
    }
  }

  /**
   * Refund: return SOLD seats to AVAILABLE so they can be resold, and decrement
   * the per-category sold counter. Without this, refunded movie seats would stay
   * SOLD forever (the authoritative guard) — permanent inventory loss.
   */
  async refund(tx: Prisma.TransactionClient, ctx: RefundContext): Promise<void> {
    const seatIds = ctx.tickets.map((t) => t.seatId).filter((id): id is string => Boolean(id));
    if (seatIds.length > 0) {
      await tx.$executeRaw`
        UPDATE "ShowSeat"
        SET ${freeSeatSet()}
        WHERE "eventSessionId" = ${ctx.eventSessionId}
          AND "seatId" IN (${Prisma.join(seatIds)})
          AND "status" = 'SOLD'
      `;
    }
    const countByType = new Map<string, number>();
    for (const t of ctx.tickets) {
      countByType.set(t.ticketTypeId, (countByType.get(t.ticketTypeId) ?? 0) + 1);
    }
    const zoneTicketTypes = tx.ticketType
      ? await tx.ticketType.findMany({
          where: { id: { in: [...countByType.keys()] }, seatZoneId: { not: null } },
          select: { id: true, seatZoneId: true },
        })
      : [];
    for (const type of zoneTicketTypes) {
      const count = countByType.get(type.id) ?? 0;
      if (!count) continue;
      await tx.$executeRaw`
        UPDATE "ShowZone"
        SET "sold" = GREATEST("sold" - ${count}, 0),
            "version" = "version" + 1,
            "updatedAt" = NOW()
        WHERE "eventSessionId" = ${ctx.eventSessionId} AND "zoneId" = ${type.seatZoneId!}
      `;
    }
    for (const [ticketTypeId, count] of countByType) {
      await tx.$executeRaw`
        UPDATE "TicketInventory"
        SET "quantitySold" = GREATEST(0, "quantitySold" - ${count}), "updatedAt" = NOW()
        WHERE "ticketTypeId" = ${ticketTypeId}
      `;
    }
  }

  /** Reuses the maintained TicketInventory counters (kept in step by this strategy). */
  async availability(
    client: Prisma.TransactionClient | PrismaLike,
    ticketTypeIds: string[],
  ): Promise<Map<string, number>> {
    const rows = await client.ticketInventory.findMany({
      where: { ticketTypeId: { in: ticketTypeIds } },
      select: {
        ticketTypeId: true,
        quantityTotal: true,
        quantitySold: true,
        quantityHeld: true,
      },
    });
    const map = new Map<string, number>();
    for (const id of ticketTypeIds) map.set(id, 0);
    for (const r of rows) {
      map.set(r.ticketTypeId, availableUnits(r.quantityTotal, r.quantitySold, r.quantityHeld));
    }
    /*
      Seats, not counters, for the types that sell seats: a house, closed or hidden seat is
      off sale without being sold, which the counters cannot see. Standing zones keep theirs.
    */
    if (canQueryRaw(client)) {
      const seats = await availableSeatsByTicketType(client, ticketTypeIds);
      for (const [id, n] of seats) map.set(id, n);
    }
    return map;
  }
}
