import { z } from 'zod';
import {
  AVAILABILITY_DISPLAY_MODES,
  FEW_LEFT_THRESHOLD_RANGE,
  FILLING_FAST_PERCENT_RANGE,
  FeeMode,
  TAX_CATEGORIES,
} from '@eticketsgo/shared-types';

/**
 * What a ticket is, for tax. One of a closed list so a typo cannot create a category no tax
 * rule will ever match; null clears it. Never inferred - see `TAX_CATEGORIES`.
 */
export const taxCategorySchema = z.enum(TAX_CATEGORIES).nullable().optional();

export const createVenueSchema = z.object({
  name: z.string().trim().min(2).max(160),
  city: z.string().trim().min(1).max(120),
  /**
   * The country the venue is in.
   *
   * -- WHY THIS IS NOT DEFAULTED ANY MORE ----------------------------------------
   * It defaulted to 'India', which meant a caller that said nothing still produced a venue
   * that CLAIMED India - and nothing downstream could tell that claim apart from one an
   * organizer actually made. Together with the column default it is why the venue could not
   * be trusted as the authority for where a space is.
   *
   * Optional now, and absent means absent. A venue that has not been asked is described less
   * precisely than one that has; it is not silently relocated to the launch market.
   */
  country: z.string().trim().min(2).max(120).optional(),
  /**
   * State, province, emirate — whatever the country calls its first-level subdivision.
   *
   * ── WHY THIS WAS MISSING AND WHY THAT MATTERED ────────────────────────────────
   * `Venue.region` has existed since the tax work and there has never been a way to set it.
   * India taxes admission where the event is HELD — s.12(6) of the IGST Act — so this column,
   * not the seller's address, decides whether a sale is CGST + SGST or IGST. Every venue an
   * organizer created through the product left it null, and null resolves to intra-state:
   * correct for most sales, wrong for every inter-state one, and wrong silently, because the
   * amount charged is identical either way. Only the invoice and the filing are wrong.
   *
   * Optional, because the column is nullable and thousands of rows predate it. A venue with
   * no region is not broken; it is just less precisely described than one with.
   */
  region: z.string().trim().max(120).optional(),
  /**
   * IANA zone, e.g. "Asia/Kolkata". A start time means the time AT THE VENUE, so this is
   * what every showtime is rendered in. Validated against the runtime's own zone database
   * rather than a hand-maintained list — a list here would go stale and reject real zones.
   */
  timezone: z
    .string()
    .trim()
    .max(64)
    .refine(
      (tz) => {
        try {
          new Intl.DateTimeFormat('en', { timeZone: tz });
          return true;
        } catch {
          return false;
        }
      },
      { message: 'Enter a valid IANA timezone, e.g. Asia/Kolkata.' },
    )
    .optional(),
  address: z.string().trim().max(400).optional(),
  capacity: z.number().int().min(1).optional(),
});
export type CreateVenueInput = z.infer<typeof createVenueSchema>;

/**
 * One performer or presenter, as buyers see them on the event page.
 *
 * Name is the only required part. Role says what they do there (Performer, Host, Organiser)
 * and bio is a line or two about them - kept short because it sits in a card, not a profile.
 */
export const eventArtistSchema = z.object({
  name: z.string().trim().min(1, 'Give the artist a name.').max(80),
  role: z.string().trim().max(60).optional(),
  bio: z.string().trim().max(300).optional(),
});
export type EventArtist = z.infer<typeof eventArtistSchema>;

/**
 * Whether the event page says "Only N left" and/or "Filling fast", and when. The rule that
 * reads these is `availabilityBadge` in shared-types.
 */
const availabilityShape = {
  availabilityDisplay: z.enum(AVAILABILITY_DISPLAY_MODES),
  fewLeftThreshold: z
    .number()
    .int()
    .min(FEW_LEFT_THRESHOLD_RANGE.min)
    .max(FEW_LEFT_THRESHOLD_RANGE.max),
  fillingFastPercent: z
    .number()
    .int()
    .min(FILLING_FAST_PERCENT_RANGE.min)
    .max(FILLING_FAST_PERCENT_RANGE.max),
};
export const eventAvailabilitySchema = z.object(availabilityShape);
export type EventAvailabilityInput = z.infer<typeof eventAvailabilitySchema>;

export const createEventSchema = z.object({
  title: z.string().trim().min(3).max(180),
  category: z.string().trim().min(2).max(80),
  /**
   * The organizer's own name for the event type, when "Other event type" was chosen. Short
   * plain text: control characters are dropped and markup is refused, because it is printed
   * on cards, the event page and emails. Empty clears it (null).
   */
  typeLabel: z
    .string()
    .transform((v) => v.replace(/[\u0000-\u001f\u007f]/g, '').trim())
    .pipe(
      z
        .string()
        .max(40, 'Keep the event type to 40 characters or fewer.')
        .refine((v) => !/[<>]/.test(v), 'The event type cannot contain < or >.'),
    )
    .transform((v) => (v === '' ? null : v))
    .nullable()
    .optional(),
  description: z.string().trim().max(8000).optional(),
  venueId: z.string().cuid(),
  /**
   * How people attend. ONLINE and HYBRID events are listed in every city of their country; the
   * venue then gives the country and the time zone, not a place anybody goes to.
   */
  attendanceMode: z.enum(['IN_PERSON', 'ONLINE', 'HYBRID']).optional(),
  /**
   * Free text shown to buyers. DESCRIBES the policy; the two fields below enforce it.
   *
   * ── WHY BOTH ──────────────────────────────────────────────────────────────────────
   * This was the only refund input the product had, and nothing read it. An organizer could
   * type "no refunds" while the platform went on offering them for 48 hours, or "refunds up
   * to a week before" while the platform closed at 48 — and the buyer, reading the prose,
   * had no way to know which one the software would actually do.
   *
   * Prose is still worth having: conditions, part-refunds, who to contact. It is a
   * supplement to the rule, not the rule.
   */
  refundPolicy: z.string().trim().max(2000).optional(),
  /** Whether this event offers refunds at all. Default preserves existing behaviour. */
  refundsEnabled: z.boolean().optional(),
  /**
   * Hours before the session starts after which refunds close. 0 means "up to start time".
   *
   * Capped at a year: a cut-off longer than the lead time on any real event is a typo, and
   * an uncapped integer here silently becomes "never refundable" for a value like 99999.
   */
  refundCutoffHours: z.number().int().min(0).max(8_760).optional(),
  /**
   * Keep selling while a session is running (walk-ups, passers-by). Off by default. Ignored
   * for cinema showtimes. See `salesCloseAt` in shared-types.
   */
  sellDuringEvent: z.boolean().optional(),
  /** With selling during the event on, stop this many minutes before the end. 0 = the end. */
  sellDuringEventStopMinutes: z.number().int().min(0).max(1_440).optional(),
  availabilityDisplay: availabilityShape.availabilityDisplay.optional(),
  fewLeftThreshold: availabilityShape.fewLeftThreshold.optional(),
  fillingFastPercent: availabilityShape.fillingFastPercent.optional(),
  feeMode: z.nativeEnum(FeeMode).default(FeeMode.CUSTOMER_PAYS),
  /**
   * Nobody pays anything for this event.
   *
   * A declaration by the organizer, not something read off the prices. If it were inferred
   * from "every ticket type is zero", an event would slip into and out of free as prices were
   * edited, and a booking taken under one reading could be confirmed under the other. Declared
   * once, it is a fact the booking, fee, payment and refund paths can all rely on — and the
   * API holds the two in agreement by refusing a priced ticket type on a free event.
   */
  isFree: z.boolean().default(false),
  /**
   * The youngest age admitted, in years: 16 is "16+". Null clears it (no age limit).
   *
   * An upper bound of 21 because that is the highest age limit any market this platform sells
   * in applies to an event; a larger number is a typo for something else.
   */
  ageLimit: z.number().int().min(1).max(21).nullable().optional(),
  /**
   * The organizer's terms, one per line; buyers see them as a numbered list. Their words, shown
   * as written. Null or an empty string clears them.
   */
  termsAndConditions: z.string().trim().max(5000).nullable().optional(),
  /** Who performs or presents, in the order to show them. Null or [] clears the list. */
  artists: z.array(eventArtistSchema).max(20).nullable().optional(),
  /**
   * The event's tax classification. Optional while no tax is charged where the event is; a
   * market with active classified tax rules refuses to sell it until it is set.
   */
  taxCategory: taxCategorySchema,
});
export type CreateEventInput = z.infer<typeof createEventSchema>;

/**
 * Whether an event keeps selling after a session starts, and until how long before its end.
 * Its own request so an organizer can change it on a live event, the day it matters, without
 * pausing sales.
 */
export const eventSalesWindowSchema = z.object({
  sellDuringEvent: z.boolean(),
  sellDuringEventStopMinutes: z.number().int().min(0).max(1_440).default(0),
});
export type EventSalesWindowInput = z.infer<typeof eventSalesWindowSchema>;

export const createSessionSchema = z
  .object({
    startsAt: z.coerce.date(),
    endsAt: z.coerce.date(),
    /**
     * WHICH layout of that space, when the space has more than one.
     *
     * An arena's basketball bowl and its end-stage concert are both live configurations of
     * the same room, so "the room's layout" stopped being a single thing the moment a space
     * could hold several. Omitting it keeps the previous behaviour - the layout in force for
     * this session's start time - which is the only sensible answer for a cinema screen, and
     * the only one that existed before.
     */
    seatMapId: z.string().cuid().optional(),
    /**
     * The room this session happens in, when it happens in one with a seat map.
     *
     * Supplying it makes the session RESERVED SEATING: buyers choose named seats from the
     * room's published layout, and each ticket is bound to one. Omitting it leaves the
     * session general admission — buyers choose a quantity.
     *
     * A property of the room rather than of the kind of event: the same concert is reserved
     * seating in a theatre and general admission in a standing arena, which is why this sits
     * on the SESSION and not on the event.
     */
    screenId: z.string().cuid().optional(),
    /**
     * The STANDING space a general-admission session is held in - a lawn, a floor, a terrace.
     *
     * Optional. Naming one makes the space's capacity a cap on the tickets put on sale for this
     * session; it never makes the session seated. Cannot be combined with `screenId`, which is
     * reserved seating in a room with a seat map.
     */
    standingSpaceId: z.string().cuid().optional(),
  })
  .refine((v) => v.endsAt > v.startsAt, {
    message: 'Session end must be after its start.',
    path: ['endsAt'],
  })
  .refine((v) => !(v.screenId && v.standingSpaceId), {
    message: 'A session is either in a seated space or in a standing space, not both.',
    path: ['standingSpaceId'],
  });
export type CreateSessionInput = z.infer<typeof createSessionSchema>;

/**
 * Put a general-admission session in a standing space, or take it out of one (`null`).
 *
 * Its own call rather than part of `updateSessionSeating`: that one REPLACES ticket types when
 * the room changes, and naming the lawn a session is on must never touch what is on sale.
 */
export const updateSessionStandingSpaceSchema = z.object({
  standingSpaceId: z.string().cuid().nullable(),
});
export type UpdateSessionStandingSpaceInput = z.infer<typeof updateSessionStandingSpaceSchema>;

/**
 * Change, add or remove a session's room after it exists.
 *
 * `null` is a meaningful value and is why this is `nullable()` rather than `optional()`:
 * omitting the field and clearing the room are different intentions, and a schema that
 * cannot tell them apart makes "make this general admission again" unexpressible.
 */
export const updateSessionSeatingSchema = z.object({
  screenId: z.string().cuid().nullable(),
  /**
   * WHICH layout of that space. Required in practice when the space has more than one
   * configuration - the server refuses to guess between them - and ignored for general
   * admission, where there is no space.
   */
  seatMapId: z.string().cuid().nullable().optional(),
});
export type UpdateSessionSeatingInput = z.infer<typeof updateSessionSeatingSchema>;

export const createTicketTypeSchema = z.object({
  eventSessionId: z.string().cuid(),
  name: z.string().trim().min(1).max(120),
  /** Face value in minor units (paise). */
  priceMinor: z.number().int().min(0),
  /**
   * Left OPEN on purpose: the server fills it in from the venue's country.
   *
   * This used to `.default('INR')`, and the organizer console has never sent one — so
   * every ticket type on the platform was priced in rupees regardless of where it was.
   * A validation schema is the wrong place to decide this: it can see the request and
   * cannot see the venue, and the venue is the only thing that knows the answer.
   */
  currency: z.string().trim().length(3).optional(),
  quantityTotal: z.number().int().min(1),
  salesStartAt: z.coerce.date().optional(),
  salesEndAt: z.coerce.date().optional(),
  maxPerOrder: z.number().int().min(1).max(50).default(10),
  /** Overrides the event's tax classification for this ticket type. Null inherits it. */
  taxCategory: taxCategorySchema,
});
export type CreateTicketTypeInput = z.infer<typeof createTicketTypeSchema>;

/** Partial ticket-type update. Server enforces sales-safety (price locked after
 *  first sale; quantity can only rise to cover committed inventory). */
export const updateTicketTypeSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  priceMinor: z.number().int().min(0).optional(),
  quantityTotal: z.number().int().min(1).optional(),
  salesStartAt: z.coerce.date().nullable().optional(),
  salesEndAt: z.coerce.date().nullable().optional(),
  maxPerOrder: z.number().int().min(1).max(50).optional(),
  status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
  taxCategory: taxCategorySchema,
});
export type UpdateTicketTypeInput = z.infer<typeof updateTicketTypeSchema>;

/**
 * Editing a venue. Every field optional — a rename should not require restating the city.
 *
 * `.partial()` of the create schema rather than a hand-written twin: a field added to one
 * and forgotten in the other is how an edit form silently stops being able to change
 * something.
 */
export const updateVenueSchema = createVenueSchema.partial();
export type UpdateVenueInput = z.infer<typeof updateVenueSchema>;
