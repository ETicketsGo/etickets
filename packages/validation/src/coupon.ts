import { z } from 'zod';

/**
 * The currency a FIXED coupon's amount is in, as an ISO 4217 code.
 *
 * Optional on the wire: the API defaults a FIXED coupon to the currency its organization sells
 * in, and ignores it for a PERCENT coupon, whose value is a percentage and means the same thing
 * in every currency.
 */
const couponCurrencySchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{3}$/, 'Use a three-letter currency code, such as INR.');

/** Discount code creation (organizer-scoped). Value is a percent (1–100) for
 *  PERCENT coupons or a fixed amount in minor units for FIXED coupons. */
export const createCouponSchema = z
  .object({
    organizationId: z.string().min(1),
    code: z
      .string()
      .trim()
      .min(3)
      .max(40)
      .regex(/^[A-Za-z0-9_-]+$/, 'Use letters, numbers, hyphen or underscore only.'),
    type: z.enum(['PERCENT', 'FIXED']),
    value: z.number().int().positive(),
    /** What a FIXED `value` is in minor units of. A FIXED coupon applies only in this currency. */
    currency: couponCurrencySchema.optional(),
    maxRedemptions: z.number().int().positive().optional(),
    startsAt: z.coerce.date().optional(),
    endsAt: z.coerce.date().optional(),
    /**
     * Show this code to every buyer at checkout, rather than requiring them to know it.
     *
     * Defaults to false. A code mailed to lapsed customers, given to one partner, or handed
     * to an influencer is worth exactly its scarcity — publishing it by default would
     * destroy that silently, and there is no way to un-publish something buyers have already
     * seen. Private codes still work; the buyer types them.
     */
    isPublic: z.boolean().optional(),
    /** Shown beside the code in the offers list, e.g. "10% off your first booking". */
    publicLabel: z.string().trim().max(80).optional(),
    /**
     * Limit the code to one of the organization's events. Omitted or null: every event of the
     * organization ("All my events"), which is what every code made before this could be.
     */
    eventId: z.string().min(1).nullable().optional(),
  })
  .refine((c) => c.type !== 'PERCENT' || c.value <= 100, {
    message: 'A percentage discount must be between 1 and 100.',
    path: ['value'],
  })
  .refine((c) => !c.startsAt || !c.endsAt || c.endsAt >= c.startsAt, {
    message: 'End must be on or after start.',
    path: ['endsAt'],
  });

/** Partial update. Code and type are immutable (the code is what buyers type, the
 *  type changes the meaning of value); everything else is editable. */
export const updateCouponSchema = z
  .object({
    value: z.number().int().positive().optional(),
    /** Ignored for a PERCENT coupon, as on create. */
    currency: couponCurrencySchema.optional(),
    maxRedemptions: z.number().int().positive().nullable().optional(),
    startsAt: z.coerce.date().nullable().optional(),
    endsAt: z.coerce.date().nullable().optional(),
    status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
    isPublic: z.boolean().optional(),
    publicLabel: z.string().trim().max(80).nullable().optional(),
    /** One event of the organization, or null for all of them. Omitted: unchanged. */
    eventId: z.string().min(1).nullable().optional(),
  })
  .refine((c) => !c.startsAt || !c.endsAt || c.endsAt >= c.startsAt, {
    message: 'End must be on or after start.',
    path: ['endsAt'],
  });

export type CreateCouponInput = z.infer<typeof createCouponSchema>;
export type UpdateCouponInput = z.infer<typeof updateCouponSchema>;
