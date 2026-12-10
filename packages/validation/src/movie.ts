import { z } from 'zod';
import { ianaTimeZoneSchema } from './common';
import { MovieStatus, SPACE_KIND_VALUES, VENUE_TEMPLATE_KEYS } from '@eticketsgo/shared-types';

export const createMovieSchema = z.object({
  title: z.string().trim().min(1).max(200),
  synopsis: z.string().trim().max(8000).optional(),
  runtimeMinutes: z.number().int().min(1).max(600),
  certificate: z.string().trim().max(10).optional(),
  language: z.string().trim().min(1).max(60),
  genres: z.array(z.string().trim().min(1).max(40)).max(10).default([]),
  releaseDate: z.coerce.date().optional(),
  posterUrl: z.string().trim().url().max(1000).optional(),
  trailerUrl: z.string().trim().url().max(1000).optional(),
  cast: z.array(z.string().trim().min(1).max(120)).max(50).default([]),
  director: z.string().trim().max(120).optional(),
});
export type CreateMovieInput = z.infer<typeof createMovieSchema>;

export const updateMovieSchema = createMovieSchema.partial();
export type UpdateMovieInput = z.infer<typeof updateMovieSchema>;

export const movieStatusSchema = z.object({
  status: z.nativeEnum(MovieStatus),
});
export type MovieStatusInput = z.infer<typeof movieStatusSchema>;

/** A cinema's legal type, in the terms a state rate order uses. */
export const LOCAL_BODY_TYPES = [
  'MUNICIPAL_CORPORATION',
  'MUNICIPALITY',
  'NAGAR_PANCHAYAT',
  'GRAM_PANCHAYAT',
  'OTHER',
] as const;
export const CINEMA_FORMATS = ['MULTIPLEX', 'SINGLE_SCREEN', 'SPECIAL_THEATRE'] as const;
export const CLIMATE_TYPES = ['AC', 'AIR_COOLED', 'NON_AC'] as const;

export const createCinemaSchema = z.object({
  name: z.string().trim().min(2).max(160),
  brand: z.string().trim().max(120).optional(),
  city: z.string().trim().min(1).max(120),
  address: z.string().trim().max(400).optional(),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
  venueId: z.string().cuid().optional(),
  /**
   * The zone this cinema's local dates and times are reckoned in.
   *
   * Optional at creation, defaulting to the launch market so an Indian operator is not made
   * to pick from six hundred names. Once stored it is AUTHORITATIVE — nothing downstream may
   * substitute a literal, a deployment region or the browser's zone.
   */
  timezone: ianaTimeZoneSchema.optional(),

  /*
    ── REGULATORY CLASSIFICATION ─────────────────────────────────────────────────────
    Where a cinema is, and what KIND of cinema it is, in the terms a rate order uses.

    These columns existed and nothing could set them. A jurisdiction that prices by local
    body, format and climate — Andhra Pradesh does — therefore had no way for an operator to
    say which slab their cinema falls in, and an unclassified cinema fails closed. The
    compliance panel could report the problem and the console could not fix it.

    All optional. Most of the world does not regulate cinema ticket prices, and a cinema
    outside such a jurisdiction should not be made to answer questions that do not apply to
    it. In a regulated one the booking path refuses until they are answered, which is the
    right place for that pressure — at the point of sale, not on a form.
  */
  country: z.string().trim().min(2).max(80).optional(),
  region: z.string().trim().min(1).max(120).optional(),
  district: z.string().trim().min(1).max(120).optional(),
  /*
    The legal type: local body, format and cooling. Still parsed here so an old client that
    sends them gets a clear refusal from the API rather than having them dropped in silence.
    Only the platform team may set them (see `cinemaLegalTypeSchema`): they decide which price
    limit a cinema sells under, so an organizer choosing them would be choosing their own cap.
  */
  /** Municipal Corporation, Municipality, Nagar/Gram Panchayat — the slab selector in AP. */
  localBodyType: z.enum(LOCAL_BODY_TYPES).optional(),
  cinemaFormat: z.enum(CINEMA_FORMATS).optional(),
  climateType: z.enum(CLIMATE_TYPES).optional(),
});
export type CreateCinemaInput = z.infer<typeof createCinemaSchema>;

export const updateCinemaSchema = createCinemaSchema.partial();
export type UpdateCinemaInput = z.infer<typeof updateCinemaSchema>;

/**
 * The platform team setting a cinema's legal type (admin only).
 *
 * Each field is required and nullable: leaving one out is a 400, and clearing one is done by
 * saying `null` on purpose, so a half-filled form cannot wipe a value nobody meant to touch.
 * The reason is kept on the audit entry, because this changes the price limit the cinema's
 * tickets are checked against.
 */
export const cinemaLegalTypeSchema = z.object({
  localBodyType: z.enum(LOCAL_BODY_TYPES).nullable(),
  cinemaFormat: z.enum(CINEMA_FORMATS).nullable(),
  climateType: z.enum(CLIMATE_TYPES).nullable(),
  reason: z.string().trim().min(5).max(500),
});
export type CinemaLegalTypeInput = z.infer<typeof cinemaLegalTypeSchema>;

export const createScreenSchema = z.object({
  name: z.string().trim().min(1).max(120),
  screenType: z.string().trim().min(1).max(20).default('2D'),
  /**
   * How many people the space holds.
   *
   * The ceiling was 2000, which is a CINEMA's ceiling. A space is any bookable area inside a
   * venue - an arena holds 18,000, a stadium several times that - so a cinema-shaped limit
   * here refused every venue this platform is meant to sell for. Raised to a figure no real
   * venue exceeds, kept finite because an unbounded integer is how a typo becomes a million
   * seats.
   *
   * It is a stated figure, not inventory: what is actually sellable comes from the layout.
   */
  capacity: z.number().int().min(1).max(250_000),
  /**
   * What kind of place it is - a cinema screen, a hall, an arena, a standing floor. Asked once,
   * here, and then used to offer only the layout templates that fit. Optional so every caller
   * written before it existed keeps working.
   */
  kind: z.enum(SPACE_KIND_VALUES).optional(),
});
export type CreateScreenInput = z.infer<typeof createScreenSchema>;

/**
 * Status is updatable but not settable at creation: a screen is born ACTIVE, and there is
 * no sensible reason to create one already in maintenance.
 */
export const updateScreenSchema = createScreenSchema.partial().extend({
  status: z.enum(['ACTIVE', 'MAINTENANCE', 'INACTIVE']).optional(),
  /** Recorded on the audit entry when the operational state changes. */
  statusReason: z.string().trim().min(3).max(500).optional(),
});
export type UpdateScreenInput = z.infer<typeof updateScreenSchema>;

/**
 * Block names are unique in a layout and row labels unique in a block. Per-event seat
 * availability and its summary address blocks and rows by name, so two "Balcony" blocks would
 * be closed together and counted as one. The layout editor's document checks the same.
 */
function uniqueBlocksAndRows(
  sections: { name: string; rowLabels: string[] }[],
  ctx: z.RefinementCtx,
): void {
  const seen = new Set<string>();
  sections.forEach((s, i) => {
    const key = s.name.trim().toLowerCase();
    if (seen.has(key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Two sections are called "${s.name}". Give each its own name.`,
        path: ['sections', i, 'name'],
      });
    }
    seen.add(key);
    const rows = s.rowLabels.map((r) => r.trim());
    if (new Set(rows).size !== rows.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Section ${s.name} has two rows with the same label.`,
        path: ['sections', i, 'rowLabels'],
      });
    }
  });
}

/** Generate a screen's seat map from a compact section spec. Each section maps to
 *  one price category with a set of rows, each holding `seatsPerRow` seats. */
export const generateSeatMapSchema = z
  .object({
    name: z.string().trim().max(120).optional(),
    sections: z
      .array(
        z.object({
          name: z.string().trim().min(1).max(80),
          categoryName: z.string().trim().min(1).max(60),
          colorHex: z
            .string()
            .trim()
            .regex(/^#([0-9a-fA-F]{6})$/)
            .optional(),
          basePriceMinor: z.number().int().min(0),
          rowLabels: z.array(z.string().trim().min(1).max(4)).min(1).max(40),
          seatsPerRow: z.number().int().min(1).max(60),
          /*
          Seats in this section that are not ordinary seats.

          The Seat model has always carried a `kind` — SEAT | GAP | WHEELCHAIR | COMPANION —
          and the generator has always hardcoded 'SEAT', so a room with a wheelchair bay
          could be described in the database but not created through the product. This is
          the missing input.

          Accessibility is deliberately a property of the LAYOUT rather than of a showing:
          a wheelchair bay is a fact about the room, and putting it on the show would let it
          differ between two screenings of the same film.

          Positions are 1-based and refer to the seat number within the row, so they line up
          with what is printed on the seat.
        */
          seatKinds: z
            .array(
              z.object({
                rowLabel: z.string().trim().min(1).max(4),
                seats: z.array(z.number().int().min(1)).min(1).max(500),
                kind: z.enum(['WHEELCHAIR', 'COMPANION', 'GAP']),
              }),
            )
            .max(200)
            .optional(),
        }),
      )
      .min(1)
      .max(20),
  })
  .superRefine((v, ctx) => uniqueBlocksAndRows(v.sections, ctx));
export type GenerateSeatMapInput = z.infer<typeof generateSeatMapSchema>;

export const scheduleShowSchema = z
  .object({
    screenId: z.string().cuid(),
    startsAt: z.coerce.date(),
    endsAt: z.coerce.date(),
    pricing: z
      .array(
        z.object({
          seatCategoryId: z.string().cuid(),
          priceMinor: z.number().int().min(0),
        }),
      )
      .optional(),
  })
  .refine((v) => v.endsAt > v.startsAt, {
    message: 'The show must end after it starts.',
    path: ['endsAt'],
  });
export type ScheduleShowInput = z.infer<typeof scheduleShowSchema>;

/**
 * Bulk show scheduling.
 *
 * A theater manager sets a day's grid — one film, one screen, a handful of start times —
 * and repeats it across a week. Doing that one request at a time is both slow and unsafe:
 * each request is individually valid and only the set collides, so conflicts surface one
 * failure at a time after some shows already exist.
 *
 * Times are wall-clock HH:mm applied to each date, which is how a schedule is published: a
 * 10:30 show is 10:30 every day and does not shift with the server's zone. End times are
 * derived from the movie's runtime rather than supplied, so a slot cannot disagree with the
 * film's length.
 */
export const bulkScheduleShowsSchema = z
  .object({
    screenId: z.string().cuid(),
    /** Explicit dates (YYYY-MM-DD). Mutually exclusive with `from`/`to`. */
    dates: z
      .array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/))
      .max(62)
      .optional(),
    /** Inclusive date range, expanded server-side. */
    from: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    to: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    /** Daily start times as wall-clock HH:mm. */
    times: z
      .array(z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/))
      .min(1)
      .max(24),
    /**
     * Minutes to add to the film's runtime for trailers and titles, so the screen is not
     * booked back-to-back against the feature length alone.
     */
    padMinutes: z.number().int().min(0).max(120).default(20),
    /** IANA zone for interpreting the wall-clock times. Defaults to the India market. */
    timezone: ianaTimeZoneSchema.optional(),
    pricing: z
      .array(z.object({ seatCategoryId: z.string().cuid(), priceMinor: z.number().int().min(0) }))
      .optional(),
    /**
     * Preview only. Returns exactly the same decisions without writing anything, so an
     * operator can resolve conflicts before committing. Defaults to true: the safe outcome
     * for a malformed or forgotten flag is "showed you the plan", never "created 40 shows".
     */
    dryRun: z.boolean().default(true),
  })
  .refine((v) => (v.dates?.length ?? 0) > 0 || (v.from && v.to), {
    message: 'Provide either explicit dates or a from/to range.',
    path: ['dates'],
  })
  .refine((v) => !(v.dates?.length && (v.from || v.to)), {
    message: 'Provide dates or a from/to range, not both.',
    path: ['dates'],
  });
export type BulkScheduleShowsInput = z.infer<typeof bulkScheduleShowsSchema>;

/**
 * Sales control and cancellation for one show.
 *
 * A reason is required for cancellation and optional for pause/reopen. Cancelling strands
 * people who have paid, and an audit trail that cannot say why is not much of an audit
 * trail; pausing is routine and usually self-evident.
 */
export const showSalesActionSchema = z.object({
  reason: z.string().trim().min(3).max(500).optional(),
});
export type ShowSalesActionInput = z.infer<typeof showSalesActionSchema>;

export const cancelShowSchema = z.object({
  reason: z.string().trim().min(3).max(500),
});
export type CancelShowInput = z.infer<typeof cancelShowSchema>;

/**
 * Move a future show.
 *
 * Only the start time is accepted; the end is recomputed from the film's runtime, so a slot
 * can never disagree with the length of what is being shown. Screen changes are deliberately
 * absent — every issued seat identifier belongs to the current screen's layout, so moving a
 * show between screens is a cancel-and-recreate, not an edit.
 */
export const rescheduleShowSchema = z.object({
  startsAt: z.coerce.date(),
  padMinutes: z.number().int().min(0).max(120).default(20),
});
export type RescheduleShowInput = z.infer<typeof rescheduleShowSchema>;

/**
 * Move one date of an EVENT (a concert, a play - anything that is not a film).
 *
 * Both ends are given. A film's end is derived from its runtime; an event has no runtime, so
 * the organizer's own end time is the only honest source. The same rule as a film otherwise:
 * only before anyone has paid for that date (see `evaluateOperation`'s EDIT_TIME).
 */
export const retimeSessionSchema = z
  .object({
    startsAt: z.coerce.date(),
    endsAt: z.coerce.date(),
  })
  .refine((v) => v.endsAt > v.startsAt, {
    message: 'End must be after start.',
    path: ['endsAt'],
  });
export type RetimeSessionInput = z.infer<typeof retimeSessionSchema>;

/**
 * Copy one screen's schedule for a day onto another date and/or another screen.
 *
 * Deliberately expressed as source day → target day rather than as a list of times: the
 * operator's intent is "the same as yesterday", and re-deriving the times from what is
 * actually scheduled is both less typing and impossible to get subtly wrong.
 *
 * Target screen defaults to the source, so the common case (copy yesterday to today) needs
 * only two dates. Copying to another screen is the same operation with one more field.
 */
export const copyScheduleSchema = z.object({
  sourceScreenId: z.string().cuid(),
  /** Local calendar date on the source screen, in `timezone`. */
  sourceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /** Defaults to the source screen. */
  targetScreenId: z.string().cuid().optional(),
  targetDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  timezone: ianaTimeZoneSchema.optional(),
  pricing: z
    .array(z.object({ seatCategoryId: z.string().cuid(), priceMinor: z.number().int().min(0) }))
    .optional(),
  dryRun: z.boolean().default(true),
});
export type CopyScheduleInput = z.infer<typeof copyScheduleSchema>;

/**
 * Set what one show charges, per seat category.
 *
 * Prices belong to the SHOW, not to the room: the seat layout describes where people sit and
 * the ticket type describes what that seat costs tonight. Two showings of the same film in
 * the same room can be priced differently, and changing a price never touches the layout.
 *
 * Whole-show, not one category at a time. An operator repricing a house is making one
 * commercial decision, and applying it as three independent writes is how a screen ends up
 * half at the old price after a failure.
 *
 * Minor units, integers only. Money never travels as a float, and `₹250.50` is 25050.
 */
export const updateShowPricingSchema = z.object({
  prices: z
    .array(
      z.object({
        ticketTypeId: z.string().cuid(),
        // Zero is allowed here and refused by readiness rather than by the schema: a free
        // preview is a real thing, and a show that is on sale for nothing is a launch
        // decision, not a malformed request.
        priceMinor: z.number().int().min(0).max(100_000_00),
      }),
    )
    .min(1)
    .max(20),
});
export type UpdateShowPricingInput = z.infer<typeof updateShowPricingSchema>;

// ── Seat layout versioning ────────────────────────────────────────────────────────

/** Clone an existing layout version into a new editable draft. */
export const cloneSeatLayoutSchema = z.object({
  name: z.string().trim().max(120).optional(),
  /**
   * Copy into another space of the same organization (a second hall built the same, a touring
   * set). Omitted: a new draft version in the layout's own space.
   */
  targetScreenId: z.string().trim().min(1).max(40).optional(),
});
export type CloneSeatLayoutInput = z.infer<typeof cloneSeatLayoutSchema>;

/**
 * Replace a DRAFT layout's contents.
 *
 * Whole-document, not a patch. A seat map is a single coherent thing — rows, categories and
 * geometry only make sense together — and merging partial edits into one is how a row ends
 * up referencing a category that the same request deleted.
 */
export const updateSeatLayoutSchema = z
  .object({
    name: z.string().trim().max(120).optional(),
    sections: z
      .array(
        z.object({
          name: z.string().trim().min(1).max(80),
          categoryName: z.string().trim().min(1).max(60),
          colorHex: z
            .string()
            .trim()
            .regex(/^#([0-9a-fA-F]{6})$/)
            .optional(),
          basePriceMinor: z.number().int().min(0),
          rowLabels: z.array(z.string().trim().min(1).max(4)).min(1).max(40),
          seatsPerRow: z.number().int().min(1).max(60),
          /**
           * Per-seat kind overrides, keyed "<row><col>" e.g. "A3". Absent seats are SEAT.
           * This is how a wheelchair bay or an aisle gap is expressed without inventing a
           * second, richer seat-map format that the generator cannot produce.
           */
          seatKinds: z
            .record(z.enum(['SEAT', 'GAP', 'WHEELCHAIR', 'COMPANION']))
            .refine((r) => Object.keys(r).length <= 5000, { message: 'At most 5000 entries.' })
            .optional(),
        }),
      )
      .min(1)
      .max(20),
  })
  .superRefine((v, ctx) => uniqueBlocksAndRows(v.sections, ctx));
export type UpdateSeatLayoutInput = z.infer<typeof updateSeatLayoutSchema>;

/**
 * Fill a draft from a venue template.
 *
 * The bounds are not decoration. `rows` and `seatsPerRow` are multiplied across every block
 * a template defines, so a stadium asked for 500 rows of 500 would try to write about four
 * million seats — a request that costs one line to send and takes the database down. Fifty
 * hundred-seat rows per block is larger than any real stand.
 */
export const applyVenueTemplateSchema = z.object({
  // From the shared catalogue, so a template the generator can build is never refused here.
  template: z.enum(VENUE_TEMPLATE_KEYS),
  rows: z.number().int().min(1).max(60).optional(),
  seatsPerRow: z.number().int().min(1).max(100).optional(),
  /**
   * Build it at about this many seats - the space's planned size - instead of the template's
   * own. Ignored when `rows` or `seatsPerRow` is given.
   */
  targetSeats: z.number().int().min(1).max(250_000).optional(),
  /**
   * How to meet `targetSeats`: EXACTLY that many (the longest rows lose a seat each until it
   * fits), AT_MOST (the biggest even room that fits under it) or AT_LEAST (the smallest even
   * room that reaches it). Left out, AT_LEAST, which is what every caller asked for before.
   */
  fit: z.enum(['EXACT', 'AT_MOST', 'AT_LEAST']).optional(),
  /**
   * What the cheapest band costs. Every other band is derived from it by the template's
   * relative weights, and the organizer edits the numbers afterwards.
   */
  basePriceMinor: z.number().int().min(0),
});
export type ApplyVenueTemplateInput = z.infer<typeof applyVenueTemplateSchema>;

/**
 * Start a NEW draft layout for a space from a template.
 *
 * The apply route above only fills a draft that already exists, and the only way to get a
 * draft was to clone a published layout - so a space with no layout at all (a new arena, a
 * hall) could never start from a shape. This creates the draft and fills it in one step.
 *
 * `name` is the configuration the layout belongs to ("Basketball", "Concert"). Left out, the
 * template's own label is used.
 */
export const createLayoutFromTemplateSchema = applyVenueTemplateSchema.extend({
  name: z.string().trim().min(1).max(80).optional(),
});
export type CreateLayoutFromTemplateInput = z.infer<typeof createLayoutFromTemplateSchema>;

/** Publish a draft, optionally dated to take effect in the future. */
export const publishSeatLayoutSchema = z.object({
  /**
   * When the version starts applying to NEWLY scheduled shows. Omitted means immediately.
   * Shows already on the schedule are pinned and are never moved by this.
   */
  effectiveFrom: z.coerce.date().optional(),
});
export type PublishSeatLayoutInput = z.infer<typeof publishSeatLayoutSchema>;

// ── Show-level seat overrides ─────────────────────────────────────────────────────

export const seatOverrideKindSchema = z.enum([
  'MANUAL_BLOCK',
  'MAINTENANCE',
  'HOUSE',
  'VIP',
  'COMPANION',
  'EMERGENCY',
  'CLOSED',
  'HIDDEN',
]);

/**
 * Block one or more seats on one show.
 *
 * A reason is mandatory. A block nobody can explain is a seat nobody dares release, and it
 * stays dead for the whole run of the film.
 */
export const blockSeatsSchema = z.object({
  seatIds: z.array(z.string().cuid()).min(1).max(500),
  kind: seatOverrideKindSchema,
  reason: z.string().trim().min(3).max(300),
  /** Auto-release deadline. Mostly used by MAINTENANCE so a cleaning block cannot be forgotten. */
  expiresAt: z.coerce.date().optional(),
  /** Sub-reason for HOUSE seats, so finance can break comps down without six enum members. */
  housePurpose: z.enum(['COMPLIMENTARY', 'PRESS', 'SPONSOR', 'MANAGEMENT', 'TECHNICAL']).optional(),
});
export type BlockSeatsInput = z.infer<typeof blockSeatsSchema>;

export const releaseSeatsSchema = z.object({
  seatIds: z.array(z.string().cuid()).min(1).max(500),
  reason: z.string().trim().min(3).max(300),
  /**
   * Required to release an EMERGENCY block. Safety blocks must not disappear because
   * somebody was clearing what looked like clutter, so undoing one is a deliberate act and
   * is audited distinctly.
   */
  force: z.boolean().optional(),
});
export type ReleaseSeatsInput = z.infer<typeof releaseSeatsSchema>;

/**
 * Open, close or hide seats for one event, without touching the venue's layout.
 *
 * Seats are named by section, row and number rather than by id so one request covers every
 * date of the event even where dates use different versions of the same layout. Seats that are
 * sold or in a checkout are never changed; other operator blocks (house, maintenance,
 * emergency) are left as they are.
 */
const nameText = z.string().trim().min(1).max(80);
const labelText = z.string().trim().min(1).max(8);
export const eventSeatAvailabilitySchema = z.object({
  /** Dates to change. Left out: every upcoming date of the event that has reserved seating. */
  sessionIds: z.array(z.string().cuid()).min(1).max(500).optional(),
  action: z.enum(['OPEN', 'CLOSE', 'HIDE']),
  target: z
    .object({
      everything: z.boolean().optional(),
      sections: z.array(nameText).max(400).optional(),
      rows: z
        .array(z.object({ section: nameText, row: labelText }))
        .max(2000)
        .optional(),
      seats: z
        .array(z.object({ section: nameText, row: labelText, seat: labelText }))
        .max(5000)
        .optional(),
      /** Every restricted-view seat (a pillar, the side of the stage). */
      restrictedView: z.boolean().optional(),
    })
    .refine(
      (t) =>
        t.everything ||
        t.restrictedView ||
        (t.sections?.length ?? 0) + (t.rows?.length ?? 0) + (t.seats?.length ?? 0) > 0,
      { message: 'Choose the sections, rows or seats to change.' },
    ),
  reason: z.string().trim().max(300).optional(),
});
export type EventSeatAvailabilityInput = z.infer<typeof eventSeatAvailabilitySchema>;
