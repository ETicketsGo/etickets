import { z } from 'zod';
import { deliverableEmailSchema } from './common';

export const bookingItemSchema = z
  .object({
    ticketTypeId: z.string().cuid(),
    quantity: z.number().int().min(1).max(20),
    /** Seat-based (movie) bookings only: the specific seats for this line.
     *  When present, seatIds.length must equal quantity. */
    seatIds: z.array(z.string().cuid()).max(20).optional(),
  })
  .refine((v) => !v.seatIds || v.seatIds.length === v.quantity, {
    message: 'The number of selected seats must match the quantity.',
    path: ['seatIds'],
  });

// Experience Commerce lines (v1.3). Add-ons and bundles are optional; a booking
// still needs at least one line overall (ticket, add-on, or bundle).
export const addOnItemSchema = z.object({
  addOnId: z.string().cuid(),
  quantity: z.number().int().min(1).max(50),
});

export const bundleItemInputSchema = z.object({
  bundleId: z.string().cuid(),
  quantity: z.number().int().min(1).max(20),
});

const bookingBody = z.object({
  eventSessionId: z.string().cuid(),
  items: z.array(bookingItemSchema).max(50).default([]),
  addOns: z.array(addOnItemSchema).max(50).optional(),
  bundles: z.array(bundleItemInputSchema).max(20).optional(),
  couponCode: z.string().trim().max(40).optional(),
  buyerName: z.string().trim().min(2).max(120),
  buyerEmail: deliverableEmailSchema,
  /**
   * The guest buyer's mobile number, with its country code. Loose here on purpose: the guest
   * route requires it and normalises it with the shared rule (`parseMobileNumber`), and the
   * account route ignores it - a signed-in buyer's booking never stores a phone.
   */
  buyerPhone: z.string().trim().max(32).optional(),
  /**
   * How the buyer intends to pay.
   *
   * A REQUEST, not a decision. The server refuses CASH unless the organizer has turned
   * it on, so a client sending it cannot conjure the option — the same reason the
   * provider is never taken from the client either.
   */
  /**
   * The state or province the BUYER is in, when they tell us.
   *
   * ── WHY IT IS OPTIONAL, AND WHY IT IS ASKED AT ALL ─────────────────────────────
   * India taxes a platform's service where the RECIPIENT is, so a Telangana buyer and a
   * Maharashtra buyer paying the same convenience fee are owed to different governments —
   * IGST across a border, CGST + SGST within one. The AMOUNT is identical either way,
   * which is exactly why this can be optional: getting it wrong never overcharges anybody,
   * it only misattributes at filing.
   *
   * Absent, the engine falls back to treating the sale as intra-state, which is also what
   * the law does for an unregistered buyer with no address on record. So an empty field is
   * a defined answer rather than a gap.
   */
  buyerRegion: z.string().trim().min(2).max(64).optional(),
  /**
   * The tracked share link the buyer arrived by (`?src=whatsapp`). Loose here on purpose: the
   * server keeps it only when it is on the fixed allow-list (`parseShareSource`) and otherwise
   * stores nothing, so an odd value never turns a booking away.
   */
  source: z.string().trim().max(32).optional(),
  paymentMethod: z.enum(['ONLINE', 'CASH']).optional(),
  /**
   * The `feeScheduleVersion` of the quote the buyer saw. Optional. When it is sent and the
   * booking fee schedule has been changed since, the booking is refused (409
   * FEE_SCHEDULE_CHANGED) so the buyer can see the new total, instead of being charged a fee
   * they were never shown.
   */
  feeScheduleVersion: z.string().trim().min(1).max(64).optional(),
});

const atLeastOneItem = {
  check: (v: { items: unknown[]; addOns?: unknown[]; bundles?: unknown[] }) =>
    v.items.length + (v.addOns?.length ?? 0) + (v.bundles?.length ?? 0) >= 1,
  message: { message: 'Add at least one item to your cart.', path: ['items'] },
};

/** A booking body with the buyer's name and a deliverable email: the guest route. */
export const createBookingSchema = bookingBody.refine(atLeastOneItem.check, atLeastOneItem.message);
export type CreateBookingInput = z.infer<typeof createBookingSchema>;

/**
 * The signed-in route: name and email may be left out, and the server takes them from the
 * account (owner decision 2026-12-24: a phone-registered customer is not asked for an email
 * just to buy). When sent (older web and app builds always send both), the same rules apply,
 * so a reserved placeholder address can still never be TYPED in.
 */
export const createAccountBookingSchema = bookingBody
  .extend({
    buyerName: z.string().trim().min(2).max(120).optional(),
    buyerEmail: deliverableEmailSchema.optional(),
  })
  .refine(atLeastOneItem.check, atLeastOneItem.message);
export type CreateAccountBookingInput = z.infer<typeof createAccountBookingSchema>;

/**
 * A sale at the counter: the organizer's staff sell tickets to the person in front of them,
 * take the cash, and the tickets are issued at once.
 *
 * No `paymentMethod`: the server decides it (cash, or nothing for a free event). The email is
 * optional because a walk-up buyer may not give one; the tickets are printed either way, and
 * the confirmation then goes to the organization's own contact address.
 */
export const counterSaleSchema = z.object({
  eventSessionId: z.string().cuid(),
  items: z.array(bookingItemSchema).min(1).max(50),
  buyerName: z.string().trim().min(2).max(120),
  buyerEmail: deliverableEmailSchema.optional(),
});
export type CounterSaleInput = z.infer<typeof counterSaleSchema>;

/**
 * Price a cart WITHOUT creating anything.
 *
 * The buyer's cart, minus the buyer. A quote holds no seats, writes no rows and redeems no
 * coupon — it exists so the seat screen can show fees and tax before the customer commits,
 * instead of the total appearing for the first time one screen later.
 */
export const quoteBookingSchema = z
  .object({
    eventSessionId: z.string().cuid(),
    items: z.array(bookingItemSchema).max(50).default([]),
    addOns: z.array(addOnItemSchema).max(50).optional(),
    bundles: z.array(bundleItemInputSchema).max(20).optional(),
    couponCode: z.string().trim().max(40).optional(),
    /** See `createBookingSchema.buyerRegion`. Quoted with it so the breakdown shown before
     *  the buyer commits is the one they are charged. */
    buyerRegion: z.string().trim().min(2).max(64).optional(),
  })
  .refine((v) => v.items.length + (v.addOns?.length ?? 0) + (v.bundles?.length ?? 0) >= 1, {
    message: 'Add at least one item to price.',
    path: ['items'],
  });
export type QuoteBookingInput = z.infer<typeof quoteBookingSchema>;

export const createPaymentSchema = z.object({
  bookingId: z.string().cuid(),
});
export type CreatePaymentInput = z.infer<typeof createPaymentSchema>;

export const refundRequestSchema = z.object({
  bookingId: z.string().cuid(),
  reason: z.string().trim().min(3).max(500),
  ticketIds: z.array(z.string().cuid()).max(200).optional(),
});
export type RefundRequestInput = z.infer<typeof refundRequestSchema>;
