import type {
  EventVersion,
  VersionAddOn,
  VersionBundle,
  VersionSession,
  VersionTicket,
} from './event-version';

/**
 * What changed between two versions of an event, value by value.
 *
 * Pure: the same two versions always give the same list in the same order, so the admin
 * console, the email and the organizer portal cannot disagree about what was submitted.
 *
 * A row, a ticket or a show is matched by id. A ticket deleted and a new one added with the
 * same name is therefore "removed" plus "added", which is what happened: the old ticket's
 * buyers keep the old ticket.
 *
 * Values that are the same are not listed, and nothing is listed for a field the version does
 * not carry. "Changed and then changed back" is no change.
 */
export type ChangeGroup =
  'details' | 'venue' | 'policies' | 'schedule' | 'tickets' | 'extras' | 'media';
export type ChangeKind = 'added' | 'removed' | 'modified';
export type ChangeValueType =
  | 'text'
  | 'longText'
  | 'number'
  | 'hours'
  | 'boolean'
  | 'money'
  | 'datetime'
  | 'enum'
  | 'list'
  | 'item';

export interface EventChange {
  /** A stable code for the field, e.g. `description`, `ticket.priceMinor`, `session`. */
  field: string;
  group: ChangeGroup;
  kind: ChangeKind;
  valueType: ChangeValueType;
  before: unknown;
  after: unknown;
  /** Which ticket, show, add-on or bundle the change is about, when it is about one. */
  subject?: {
    ticket?: string;
    session?: string;
    addOn?: string;
    bundle?: string;
  };
  currency?: string;
  timeZone?: string | null;
  /**
   * Whether the change is one review exists for. Images are not: the owner decided a picture
   * changes without review. They are still listed, so a reviewer sees them.
   */
  reviewed: boolean;
  /** Worth putting in an email's short list ahead of the rest. */
  important: boolean;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

type Spec<T> = {
  key: keyof T & string;
  field: string;
  type: ChangeValueType;
  important?: boolean;
};

const EVENT_FIELDS: (Spec<EventVersion> & { group: ChangeGroup })[] = [
  { key: 'title', field: 'title', type: 'text', group: 'details', important: true },
  { key: 'category', field: 'category', type: 'text', group: 'details' },
  { key: 'typeLabel', field: 'typeLabel', type: 'text', group: 'details' },
  { key: 'description', field: 'description', type: 'longText', group: 'details', important: true },
  { key: 'attendanceMode', field: 'attendanceMode', type: 'enum', group: 'details' },
  { key: 'artists', field: 'artists', type: 'list', group: 'details' },
  { key: 'ageLimit', field: 'ageLimit', type: 'number', group: 'policies', important: true },
  {
    key: 'refundsEnabled',
    field: 'refundsEnabled',
    type: 'boolean',
    group: 'policies',
    important: true,
  },
  {
    key: 'refundCutoffHours',
    field: 'refundCutoffHours',
    type: 'hours',
    group: 'policies',
    important: true,
  },
  {
    key: 'refundPolicy',
    field: 'refundPolicy',
    type: 'longText',
    group: 'policies',
    important: true,
  },
  {
    key: 'termsAndConditions',
    field: 'termsAndConditions',
    type: 'longText',
    group: 'policies',
    important: true,
  },
  { key: 'isFree', field: 'isFree', type: 'boolean', group: 'tickets', important: true },
  { key: 'feeMode', field: 'feeMode', type: 'enum', group: 'tickets', important: true },
  { key: 'taxCategory', field: 'taxCategory', type: 'enum', group: 'tickets' },
];

const VENUE_FIELDS: Spec<EventVersion['venue']>[] = [
  { key: 'name', field: 'venue.name', type: 'text', important: true },
  { key: 'address', field: 'venue.address', type: 'text', important: true },
  { key: 'city', field: 'venue.city', type: 'text', important: true },
  { key: 'region', field: 'venue.region', type: 'text' },
  { key: 'country', field: 'venue.country', type: 'text', important: true },
  { key: 'timezone', field: 'venue.timezone', type: 'text', important: true },
];

const SESSION_FIELDS: Spec<VersionSession>[] = [
  { key: 'startsAt', field: 'session.startsAt', type: 'datetime', important: true },
  { key: 'endsAt', field: 'session.endsAt', type: 'datetime', important: true },
  { key: 'status', field: 'session.status', type: 'enum', important: true },
  { key: 'room', field: 'session.room', type: 'text', important: true },
  { key: 'seatMapId', field: 'session.seatMap', type: 'item' },
];

const TICKET_FIELDS: Spec<VersionTicket>[] = [
  { key: 'name', field: 'ticket.name', type: 'text' },
  { key: 'priceMinor', field: 'ticket.priceMinor', type: 'money', important: true },
  { key: 'quantityTotal', field: 'ticket.quantityTotal', type: 'number', important: true },
  { key: 'maxPerOrder', field: 'ticket.maxPerOrder', type: 'number' },
  { key: 'status', field: 'ticket.status', type: 'enum', important: true },
  { key: 'salesStartAt', field: 'ticket.salesStartAt', type: 'datetime' },
  { key: 'salesEndAt', field: 'ticket.salesEndAt', type: 'datetime' },
  { key: 'taxCategory', field: 'ticket.taxCategory', type: 'enum' },
  { key: 'currency', field: 'ticket.currency', type: 'text', important: true },
];

const ADDON_FIELDS: Spec<VersionAddOn>[] = [
  { key: 'name', field: 'addOn.name', type: 'text' },
  { key: 'description', field: 'addOn.description', type: 'longText' },
  { key: 'priceMinor', field: 'addOn.priceMinor', type: 'money', important: true },
  { key: 'maxPerOrder', field: 'addOn.maxPerOrder', type: 'number' },
  { key: 'enabled', field: 'addOn.enabled', type: 'boolean' },
  { key: 'salesStartAt', field: 'addOn.salesStartAt', type: 'datetime' },
  { key: 'salesEndAt', field: 'addOn.salesEndAt', type: 'datetime' },
];

const BUNDLE_FIELDS: Spec<VersionBundle>[] = [
  { key: 'name', field: 'bundle.name', type: 'text' },
  { key: 'description', field: 'bundle.description', type: 'longText' },
  { key: 'pricingKind', field: 'bundle.pricingKind', type: 'enum' },
  { key: 'priceMinor', field: 'bundle.priceMinor', type: 'money', important: true },
  { key: 'discountPercent', field: 'bundle.discountPercent', type: 'number', important: true },
  { key: 'maxPerOrder', field: 'bundle.maxPerOrder', type: 'number' },
  { key: 'enabled', field: 'bundle.enabled', type: 'boolean' },
  { key: 'items', field: 'bundle.items', type: 'list' },
];

function fieldChanges<T>(
  specs: Spec<T>[],
  before: T,
  after: T,
  base: Omit<EventChange, 'field' | 'kind' | 'valueType' | 'before' | 'after' | 'important'>,
): EventChange[] {
  const out: EventChange[] = [];
  for (const s of specs) {
    const b = before[s.key];
    const a = after[s.key];
    if (same(b, a)) continue;
    const empty = (v: unknown) =>
      v === null || v === undefined || (Array.isArray(v) && v.length === 0);
    out.push({
      ...base,
      field: s.field,
      kind: empty(b) ? 'added' : empty(a) ? 'removed' : 'modified',
      valueType: s.type,
      before: b ?? null,
      after: a ?? null,
      important: Boolean(s.important),
    });
  }
  return out;
}

function matched<T extends { id: string }>(before: T[], after: T[]) {
  const prev = new Map(before.map((x) => [x.id, x]));
  const next = new Map(after.map((x) => [x.id, x]));
  return {
    removed: before.filter((x) => !next.has(x.id)),
    added: after.filter((x) => !prev.has(x.id)),
    kept: after.filter((x) => prev.has(x.id)).map((x) => [prev.get(x.id)!, x] as const),
  };
}

const ticketSummary = (t: VersionTicket) => ({
  name: t.name,
  priceMinor: t.priceMinor,
  currency: t.currency,
  quantityTotal: t.quantityTotal,
});

export function diffEventVersions(before: EventVersion, after: EventVersion): EventChange[] {
  const tz = after.venue.timezone ?? before.venue.timezone ?? null;
  const changes: EventChange[] = [];

  for (const s of EVENT_FIELDS) {
    changes.push(
      ...fieldChanges([s], before, after, { group: s.group, reviewed: true, timeZone: tz }),
    );
  }
  if (before.venue.id !== after.venue.id) {
    changes.push({
      field: 'venue',
      group: 'venue',
      kind: 'modified',
      valueType: 'item',
      before: before.venue.name,
      after: after.venue.name,
      reviewed: true,
      important: true,
    });
  }
  changes.push(
    ...fieldChanges(VENUE_FIELDS, before.venue, after.venue, { group: 'venue', reviewed: true }),
  );

  // Shows and their tickets.
  const sessions = matched(before.sessions, after.sessions);
  for (const s of sessions.removed) {
    changes.push({
      field: 'session',
      group: 'schedule',
      kind: 'removed',
      valueType: 'datetime',
      before: s.startsAt,
      after: null,
      timeZone: tz,
      reviewed: true,
      important: true,
    });
  }
  for (const s of sessions.added) {
    changes.push({
      field: 'session',
      group: 'schedule',
      kind: 'added',
      valueType: 'datetime',
      before: null,
      after: s.startsAt,
      timeZone: tz,
      reviewed: true,
      important: true,
    });
    for (const t of s.ticketTypes) {
      changes.push({
        field: 'ticket',
        group: 'tickets',
        kind: 'added',
        valueType: 'item',
        before: null,
        after: ticketSummary(t),
        subject: { ticket: t.name, session: s.startsAt },
        currency: t.currency,
        timeZone: tz,
        reviewed: true,
        important: true,
      });
    }
  }
  for (const [b, a] of sessions.kept) {
    changes.push(
      ...fieldChanges(SESSION_FIELDS, b, a, {
        group: 'schedule',
        subject: { session: b.startsAt },
        timeZone: tz,
        reviewed: true,
      }),
    );
    const tickets = matched(b.ticketTypes, a.ticketTypes);
    for (const t of tickets.removed) {
      changes.push({
        field: 'ticket',
        group: 'tickets',
        kind: 'removed',
        valueType: 'item',
        before: ticketSummary(t),
        after: null,
        subject: { ticket: t.name, session: a.startsAt },
        currency: t.currency,
        timeZone: tz,
        reviewed: true,
        important: true,
      });
    }
    for (const t of tickets.added) {
      changes.push({
        field: 'ticket',
        group: 'tickets',
        kind: 'added',
        valueType: 'item',
        before: null,
        after: ticketSummary(t),
        subject: { ticket: t.name, session: a.startsAt },
        currency: t.currency,
        timeZone: tz,
        reviewed: true,
        important: true,
      });
    }
    for (const [tb, ta] of tickets.kept) {
      changes.push(
        ...fieldChanges(TICKET_FIELDS, tb, ta, {
          group: 'tickets',
          subject: { ticket: ta.name, session: a.startsAt },
          currency: ta.currency,
          timeZone: tz,
          reviewed: true,
        }),
      );
    }
  }

  // Add-ons and bundles (offers).
  const addOns = matched(before.addOns, after.addOns);
  for (const x of addOns.removed)
    changes.push(
      itemChange(
        'addOn',
        'removed',
        { name: x.name, priceMinor: x.priceMinor, currency: x.currency },
        x.currency,
        { addOn: x.name },
      ),
    );
  for (const x of addOns.added)
    changes.push(
      itemChange(
        'addOn',
        'added',
        { name: x.name, priceMinor: x.priceMinor, currency: x.currency },
        x.currency,
        { addOn: x.name },
      ),
    );
  for (const [b, a] of addOns.kept)
    changes.push(
      ...fieldChanges(ADDON_FIELDS, b, a, {
        group: 'extras',
        subject: { addOn: a.name },
        currency: a.currency,
        reviewed: true,
      }),
    );
  const bundles = matched(before.bundles, after.bundles);
  for (const x of bundles.removed)
    changes.push(
      itemChange(
        'bundle',
        'removed',
        { name: x.name, priceMinor: x.priceMinor, currency: x.currency },
        x.currency,
        { bundle: x.name },
      ),
    );
  for (const x of bundles.added)
    changes.push(
      itemChange(
        'bundle',
        'added',
        { name: x.name, priceMinor: x.priceMinor, currency: x.currency },
        x.currency,
        { bundle: x.name },
      ),
    );
  for (const [b, a] of bundles.kept)
    changes.push(
      ...fieldChanges(BUNDLE_FIELDS, b, a, {
        group: 'extras',
        subject: { bundle: a.name },
        currency: a.currency,
        reviewed: true,
      }),
    );

  // Images: listed, never a reason for review on their own.
  const images = matched(before.images, after.images);
  for (const i of images.removed)
    changes.push({
      field: 'image',
      group: 'media',
      kind: 'removed',
      valueType: 'item',
      before: i.id,
      after: null,
      reviewed: false,
      important: true,
    });
  for (const i of images.added)
    changes.push({
      field: 'image',
      group: 'media',
      kind: 'added',
      valueType: 'item',
      before: null,
      after: i.id,
      reviewed: false,
      important: true,
    });
  const order = (v: EventVersion) =>
    v.images
      .map((i) => i.id)
      .filter(
        (id) => after.images.some((x) => x.id === id) && before.images.some((x) => x.id === id),
      );
  if (!same(order(before), order(after))) {
    changes.push({
      field: 'image.order',
      group: 'media',
      kind: 'modified',
      valueType: 'list',
      before: order(before),
      after: order(after),
      reviewed: false,
      important: false,
    });
  }
  return changes;
}

function itemChange(
  kind: 'addOn' | 'bundle',
  change: 'added' | 'removed',
  value: { name: string; priceMinor: number | null; currency: string },
  currency: string,
  subject: EventChange['subject'],
): EventChange {
  return {
    field: kind,
    group: 'extras',
    kind: change,
    valueType: 'item',
    before: change === 'removed' ? value : null,
    after: change === 'added' ? value : null,
    subject,
    currency,
    reviewed: true,
    important: true,
  };
}

/** The changes that send an event to review. */
export function reviewedChanges(changes: EventChange[]): EventChange[] {
  return changes.filter((c) => c.reviewed);
}
