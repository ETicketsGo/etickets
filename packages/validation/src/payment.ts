import { z } from 'zod';

// ─── Stripe Connect onboarding (organizer self-service) ───

// Path param for organizer-scoped Connect routes. Organization ids are cuids.
export const organizerIdParamSchema = z.object({
  organizerId: z.string().cuid(),
});
export type OrganizerIdParam = z.infer<typeof organizerIdParamSchema>;

// Creating/linking a connected account. The account always opens in the organization's
// country of registration; `country` (ISO-3166 alpha-2) is optional and, when sent, must
// match it. It used to default to US, which opened US accounts for any organization.
export const createConnectAccountSchema = z.object({
  country: z.string().trim().toUpperCase().length(2).optional(),
  // The organizer's business email (Stripe prefills onboarding with it). Optional.
  email: z.string().trim().toLowerCase().email().optional(),
});
export type CreateConnectAccountInput = z.infer<typeof createConnectAccountSchema>;

// ─── Stripe checkout (customer) ───

export const stripeCheckoutSchema = z.object({
  bookingId: z.string().cuid(),
});
export type StripeCheckoutInput = z.infer<typeof stripeCheckoutSchema>;

// ─── Razorpay Checkout verification (India) ───

export const razorpayVerifySchema = z.object({
  razorpay_order_id: z.string().trim().min(1),
  razorpay_payment_id: z.string().trim().min(1),
  razorpay_signature: z.string().trim().min(1),
});
export type RazorpayVerifyInput = z.infer<typeof razorpayVerifySchema>;

// Link an organizer's Razorpay Linked Account (created via the Razorpay dashboard).
export const razorpayLinkAccountSchema = z.object({
  linkedAccountId: z.string().trim().min(1),
});
export type RazorpayLinkAccountInput = z.infer<typeof razorpayLinkAccountSchema>;

/**
 * The one form an India organizer fills in for automatic payouts. Everything else (legal name,
 * legal form, address, contacts, GSTIN/PAN, bank account) is read from what they already saved;
 * the API checks PAN formats and which fields their legal form needs.
 */
export const razorpayLinkedAccountFormSchema = z.object({
  category: z.string().trim().min(2).max(60),
  subcategory: z.string().trim().min(2).max(80),
  businessPan: z.string().trim().max(12).nullish(),
  stakeholderName: z.string().trim().min(2, 'Enter the name as it is on the PAN card.').max(255),
  stakeholderEmail: z.string().trim().email('Enter a valid email.').max(255),
  stakeholderPan: z.string().trim().max(12).nullish(),
  acceptTerms: z.boolean(),
});
export type RazorpayLinkedAccountFormInput = z.infer<typeof razorpayLinkedAccountFormSchema>;

// ─── Admin settlement actions ───

// Approve carries no body beyond the id path param.
export const settlementBlockSchema = z.object({
  reason: z.string().trim().min(3, 'A reason is required.').max(500),
});
export type SettlementBlockInput = z.infer<typeof settlementBlockSchema>;

// Release is idempotent server-side; an optional note is recorded in the audit trail.
export const settlementReleaseSchema = z.object({
  note: z.string().trim().max(500).optional(),
});
export type SettlementReleaseInput = z.infer<typeof settlementReleaseSchema>;

export const settlementListSchema = z.object({
  status: z
    .enum([
      'PENDING',
      'HELD',
      'ELIGIBLE',
      'APPROVED',
      'TRANSFER_PROCESSING',
      'TRANSFERRED',
      'PARTIALLY_REFUNDED',
      'BLOCKED',
      'FAILED',
      'REVERSED',
    ])
    .optional(),
  organizationId: z.string().cuid().optional(),
  eventId: z.string().cuid().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});
export type SettlementListInput = z.infer<typeof settlementListSchema>;
