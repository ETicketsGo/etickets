import { createHash } from 'crypto';

/**
 * What a reviewer approves, as one value: the event's moderation-relevant content.
 *
 * ── WHY ──────────────────────────────────────────────────────────────────────────────
 * An approved event that came back to review showed the reviewer the whole event again and
 * nothing else. Nothing kept what had been approved, so nobody could say what changed: on PROD
 * "Joy of Loops" came back with "description" named in the audit log and its approved text
 * lost for good.
 *
 * Every approval now writes this value into its own audit row (`approvedVersion`, see
 * `approvalAuditMetadata`). The audit log is append-only and is already where "who approved
 * what, when" lives, so the approved copy sits in the record of the approval rather than in a
 * second history kept beside it. A later review compares the event as it is now with the
 * version the LAST approval recorded.
 *
 * ── WHAT IS IN IT ────────────────────────────────────────────────────────────────────
 * What a buyer decides on and a reviewer checks: the event's own details and policies, the
 * venue, every show with its tickets, the add-ons and bundles, and the images. Not bookkeeping
 * (timestamps, counters, slugs) and not an image's focal point, which only moves a crop.
 *
 * Arrays are put in a fixed order and ids are kept, so the hash is the same for the same
 * content however the rows came out of the database, and the diff can tell a changed ticket
 * from a removed one plus an added one.
 */
export const EVENT_VERSION_SCHEMA = 1;

export interface VersionTicket {
  id: string;
  name: string;
  priceMinor: number;
  currency: string;
  quantityTotal: number;
  maxPerOrder: number;
  status: string;
  salesStartAt: string | null;
  salesEndAt: string | null;
  taxCategory: string | null;
}

export interface VersionSession {
  id: string;
  startsAt: string;
  endsAt: string;
  status: string;
  /** The room or standing space by name; null for general admission with no space. */
  room: string | null;
  seatMapId: string | null;
  ticketTypes: VersionTicket[];
}

export interface VersionAddOn {
  id: string;
  type: string;
  name: string;
  description: string | null;
  priceMinor: number;
  currency: string;
  maxPerOrder: number;
  enabled: boolean;
  salesStartAt: string | null;
  salesEndAt: string | null;
}

export interface VersionBundle {
  id: string;
  type: string;
  name: string;
  description: string | null;
  currency: string;
  pricingKind: string;
  priceMinor: number | null;
  discountPercent: number | null;
  maxPerOrder: number;
  enabled: boolean;
  salesStartAt: string | null;
  salesEndAt: string | null;
  /** "ticket:<id> x2" / "addon:<id> x1", sorted. */
  items: string[];
}

export interface VersionImage {
  id: string;
  position: number;
}

export interface EventVersion {
  schema: typeof EVENT_VERSION_SCHEMA;
  title: string;
  category: string;
  typeLabel: string | null;
  description: string | null;
  attendanceMode: string;
  venue: {
    id: string;
    name: string;
    address: string | null;
    city: string;
    region: string | null;
    country: string | null;
    timezone: string | null;
  };
  feeMode: string;
  isFree: boolean;
  taxCategory: string | null;
  refundsEnabled: boolean;
  refundCutoffHours: number;
  refundPolicy: string | null;
  ageLimit: number | null;
  termsAndConditions: string | null;
  artists: string[];
  sessions: VersionSession[];
  addOns: VersionAddOn[];
  bundles: VersionBundle[];
  images: VersionImage[];
}

/** The Prisma `select` that reads everything `toEventVersion` needs, in one query. */
export const EVENT_VERSION_SELECT = {
  title: true,
  category: true,
  typeLabel: true,
  description: true,
  attendanceMode: true,
  feeMode: true,
  isFree: true,
  taxCategory: true,
  refundsEnabled: true,
  refundCutoffHours: true,
  refundPolicy: true,
  ageLimit: true,
  termsAndConditions: true,
  artists: true,
  venue: {
    select: {
      id: true,
      name: true,
      address: true,
      city: true,
      region: true,
      country: true,
      timezone: true,
    },
  },
  sessions: {
    select: {
      id: true,
      startsAt: true,
      endsAt: true,
      status: true,
      seatMapId: true,
      screen: { select: { name: true } },
      standingSpace: { select: { name: true } },
      ticketTypes: {
        select: {
          id: true,
          name: true,
          priceMinor: true,
          currency: true,
          quantityTotal: true,
          maxPerOrder: true,
          status: true,
          salesStartAt: true,
          salesEndAt: true,
          taxCategory: true,
        },
      },
    },
  },
  addOns: {
    select: {
      id: true,
      type: true,
      name: true,
      description: true,
      priceMinor: true,
      currency: true,
      maxPerOrder: true,
      enabled: true,
      salesStartAt: true,
      salesEndAt: true,
    },
  },
  bundles: {
    select: {
      id: true,
      type: true,
      name: true,
      description: true,
      currency: true,
      pricingKind: true,
      priceMinor: true,
      discountPercent: true,
      maxPerOrder: true,
      enabled: true,
      salesStartAt: true,
      salesEndAt: true,
      items: { select: { ticketTypeId: true, addOnId: true, quantity: true } },
    },
  },
  images: { select: { id: true, position: true } },
} as const;

type Dateish = Date | string | null | undefined;
const iso = (d: Dateish): string | null => (d ? new Date(d).toISOString() : null);
/** Blank text and missing text are the same content. */
const text = (v: unknown): string | null => {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
};
const byId = <T extends { id: string }>(a: T, b: T) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function artistNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((a) =>
      typeof a === 'string' ? a : a && typeof a === 'object' && 'name' in a ? String(a.name) : '',
    )
    .map((s) => s.trim())
    .filter(Boolean);
}

/* eslint-disable @typescript-eslint/no-explicit-any */
/** The row `EVENT_VERSION_SELECT` reads, as one comparable value. */
export function toEventVersion(row: any): EventVersion {
  return {
    schema: EVENT_VERSION_SCHEMA,
    title: String(row.title ?? '').trim(),
    category: String(row.category ?? '').trim(),
    typeLabel: text(row.typeLabel),
    description: text(row.description),
    attendanceMode: String(row.attendanceMode ?? 'IN_PERSON'),
    venue: {
      id: row.venue?.id ?? '',
      name: String(row.venue?.name ?? ''),
      address: text(row.venue?.address),
      city: String(row.venue?.city ?? ''),
      region: text(row.venue?.region),
      country: text(row.venue?.country),
      timezone: text(row.venue?.timezone),
    },
    feeMode: String(row.feeMode ?? ''),
    isFree: Boolean(row.isFree),
    taxCategory: text(row.taxCategory),
    refundsEnabled: Boolean(row.refundsEnabled),
    refundCutoffHours: Number(row.refundCutoffHours ?? 0),
    refundPolicy: text(row.refundPolicy),
    ageLimit: row.ageLimit ?? null,
    termsAndConditions: text(row.termsAndConditions),
    artists: artistNames(row.artists),
    sessions: (row.sessions ?? [])
      .map((s: any): VersionSession => ({
        id: s.id,
        startsAt: iso(s.startsAt)!,
        endsAt: iso(s.endsAt)!,
        status: String(s.status),
        room: text(s.screen?.name ?? s.standingSpace?.name),
        seatMapId: s.seatMapId ?? null,
        ticketTypes: (s.ticketTypes ?? [])
          .map((t: any): VersionTicket => ({
            id: t.id,
            name: String(t.name ?? '').trim(),
            priceMinor: Number(t.priceMinor),
            currency: String(t.currency),
            quantityTotal: Number(t.quantityTotal),
            maxPerOrder: Number(t.maxPerOrder),
            status: String(t.status),
            salesStartAt: iso(t.salesStartAt),
            salesEndAt: iso(t.salesEndAt),
            taxCategory: text(t.taxCategory),
          }))
          .sort(byId),
      }))
      .sort(byId),
    addOns: (row.addOns ?? [])
      .map((a: any): VersionAddOn => ({
        id: a.id,
        type: String(a.type),
        name: String(a.name ?? '').trim(),
        description: text(a.description),
        priceMinor: Number(a.priceMinor),
        currency: String(a.currency),
        maxPerOrder: Number(a.maxPerOrder),
        enabled: Boolean(a.enabled),
        salesStartAt: iso(a.salesStartAt),
        salesEndAt: iso(a.salesEndAt),
      }))
      .sort(byId),
    bundles: (row.bundles ?? [])
      .map((b: any): VersionBundle => ({
        id: b.id,
        type: String(b.type),
        name: String(b.name ?? '').trim(),
        description: text(b.description),
        currency: String(b.currency),
        pricingKind: String(b.pricingKind),
        priceMinor: b.priceMinor ?? null,
        discountPercent: b.discountPercent ?? null,
        maxPerOrder: Number(b.maxPerOrder),
        enabled: Boolean(b.enabled),
        salesStartAt: iso(b.salesStartAt),
        salesEndAt: iso(b.salesEndAt),
        items: (b.items ?? [])
          .map((i: any) =>
            i.ticketTypeId
              ? `ticket:${i.ticketTypeId} x${i.quantity}`
              : `addon:${i.addOnId} x${i.quantity}`,
          )
          .sort(),
      }))
      .sort(byId),
    images: (row.images ?? [])
      .map((i: any): VersionImage => ({ id: i.id, position: Number(i.position) }))
      .sort((a: VersionImage, b: VersionImage) => a.position - b.position || byId(a, b)),
  };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

/** Keys in a fixed order at every depth, so equal content always serialises the same way. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * A short fingerprint of a version. The admin console sends back the revision it showed, and
 * the API approves only if the event still has exactly that content.
 */
export function versionRevision(version: EventVersion): string {
  return createHash('sha256').update(canonical(version)).digest('hex').slice(0, 20);
}

/** What an approval writes into its audit row. */
export interface ApprovedVersionRecord {
  schema: typeof EVENT_VERSION_SCHEMA;
  revision: string;
  version: EventVersion;
}

export function approvedVersionRecord(version: EventVersion): ApprovedVersionRecord {
  return { schema: EVENT_VERSION_SCHEMA, revision: versionRevision(version), version };
}

/** An `approvedVersion` read back from an audit row, or null when the row has none. */
export function readApprovedVersion(metadata: unknown): ApprovedVersionRecord | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const rec = (metadata as Record<string, unknown>).approvedVersion as
    ApprovedVersionRecord | undefined;
  if (!rec || rec.schema !== EVENT_VERSION_SCHEMA || !rec.version || !rec.revision) return null;
  return rec;
}
