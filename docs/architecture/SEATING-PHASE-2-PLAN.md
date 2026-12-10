# Seating phase 2: what the designer does not draw yet

Status (2026-12-10, PR #760): all eight items BUILT on QA (designer, storefront and booking
rule). Written alongside PR #760 (quick seating and event seat availability).

## Production release (2026-12-10)

Released, owner-authorized. PR #760 merged as `a9ccdde1`; production api, worker,
organizer-web and customer-web run `a9ccdde1` (deployments 881e9d71, ce3e6b76, 4ed16512,
0ba3fd20). admin-web is unchanged (a638b66a). Migrations 167 -> 170, all additive.

- Before: backup `etg-production-predeploy-2026-12-10T22-26-49Z.dump`, restore drill matched
  147 tables + 2 facts; off-Railway copy, sha256 4d3bf13df4a5b895.
- After: data counts and the payment sum unchanged; public availability of every published
  event identical; smoke 15/0/3; verify-deployed current with 6/6 probes; job queues 7, 22
  repeatable, 0 failed.
- Production had no seat layouts yet, so no existing seating record changed. Seat-based
  journeys (quick seating, layouts, whole units, pay at the venue for a box) were proven on
  QA, not in production: no artificial bookings or layouts were made there.
- Rollback: api f4907a14, worker 830a2bd8, organizer-web 033bfd40, customer-web 0b38bb67.
  The schema needs no rollback (old code ignores the new columns). Once an organizer closes
  or hides seats, the older api cannot read those seats' new kinds (CLOSED, HIDDEN), so a
  rollback after that point needs those seats reopened first.

The seating initiative is closed. Open QA item: QA-DISK-1 (QA disk size, deferred).

## Built in #760

- Data: layout `landmarks`; section `curveDeg`, `arrangement` (ROWS, TABLES, BOXES, BOOTHS),
  `soldWhole`; row `offsetHalf` (migration `20261210160000_layout_shapes_and_whole_rows`).
  Saved, loaded, cloned and sent to buyers.
- Booking: a block sold whole holds every open seat of a row or none
  (`apps/api/src/inventory/whole-rows.ts`, inside the booking transaction; at most 10 seats a
  unit, a ticket type's per-order limit). The hold itself is unchanged, so no booking-engine
  ADR is needed: boxes, tables and booths are rows sold whole.
- A unit with a sold seat (a partial refund, or seats sold one by one before the block was
  made a box) is NOT sold seat by seat: the hold refuses it and every count leaves its free
  seats out (`IN_PART_SOLD_UNIT`, reported to organizers as `partSoldUnits`). The existing
  booking is untouched. The organizer brings the box back by cancelling the rest of that
  booking, or sells the block by the seat in a new layout version.
- Pay at venue: the per-reservation seat cap (default 6) stays; an order that is exactly one
  whole unit (at most 10) may be reserved. Every other pay-at-venue limit is unchanged.
- Capacity: the event list, dashboard and venue report count reserved dates from sellable
  seats, as the event page does (`capacityByEvent` in `session-seat-counts.ts`).
- Buyer map rotation (item 8) is client-only: the plan turns in 90 degree steps, labels stay
  upright, hit testing is unchanged.
- Copy a layout to another space of the same organization (`clone` with `targetScreenId`).
- One geometry for all drawings: `packages/web-kit/src/seat-geometry.ts`.

This list is separate from the defects fixed in #760. Every item reuses the
layout document (`packages/validation/src/seat-layout-document.ts`) and the designer
(`apps/organizer-web/lib/layout-editor.ts`). No new seat model is needed.

## Already supported (no work)

- Any number of seats, up to 30,000 positions per layout, with sections, levels and balconies (`tier`).
- Aisles, gaps, wheelchair spaces with companion seats, house seats, and restricted-view seats.
- Section outlines (`shape`) and rotation (`rotationDeg`). Arena and stadium shapes are available as templates.
- Standing areas (`zones`) with a capacity and a ticket category.
- Clone a published layout into a new draft in the same space.
- Per event or session: open, close or hide sections, rows and seats. This covers corners, backstage
  and restricted view (#760).

## Phase 2 items, in suggested order

| #   | Item                                                                   | Size | How (reusing what exists)                                                                                                                     |
| --- | ---------------------------------------------------------------------- | ---- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Renumber a row or section (left to right, right to left, odd and even) | S    | Reuse `numberRow` from quick seating on a selected row in the designer. Write `labels`. Refuse while sessions with sold seats use the layout. |
| 2   | Copy a layout to another space at the same venue                       | S    | Do the existing clone with a target `screenId`. Same document, new draft.                                                                     |
| 3   | Entrances, exits, walkways and stage as labelled landmarks             | M    | Add an optional `landmarks[]` to the document: kind, label and shape. Draw only. Nothing is sold. Buyers see the landmarks on the map.        |
| 4   | Staggered rows (each row shifted half a seat)                          | M    | Add an optional `offset` per row, in half seats. The renderer shifts the row. Seat identity is unchanged.                                     |
| 5   | Curved rows                                                            | M    | Add an optional `curve` per section (radius, or degrees of arc). The renderer bends the rows. Hit testing uses the same transform.            |
| 6   | Boxes and private suites sold whole                                    | M    | A section flagged `soldAs: 'BOX'` with a fixed seat count. Checkout holds every seat in it together, as one hold.                             |
| 7   | Tables and booths (sold by seat or by table)                           | L    | A section with a `table` shape and seats placed around it, sold by seat or as a whole like a box. Needs a "whole table" option at checkout.   |
| 8   | Buyer map rotation and an "I am facing the stage" view                 | M    | Rotation is client-only. It uses the section transforms that already exist.                                                                   |

Order reasoning: items 1 and 2 are cheap and organizers ask for them. Items 3 to 5 are drawing
only and carry no money risk. Items 6 and 7 change how a hold is made, so they need the
booking-engine review (ADR) before building.

## Rules every item keeps

- A published layout is never changed under a session that has sold seats. Edits go to a new draft.
- Anything that affects what can be sold is enforced in the API, not only in the UI. The hold stays
  `UPDATE ... WHERE status = 'AVAILABLE'`.
- Organizer copy stays plain: one question at a time, sensible defaults, and a picture of the result.
