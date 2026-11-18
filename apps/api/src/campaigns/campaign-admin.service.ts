import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { AppException, ErrorCodes } from '../common/errors';
import { countryWhere } from '../admin/country-filter';
import { dayRangeWhere } from '../admin/list-filters';
import { CampaignAction, transition, type CampaignStatus } from './campaign-state';
import { AUDIENCE_SOURCES } from './campaign-audience';
import type { AdminCampaignSort } from './campaigns.schemas';

const DAY_MS = 24 * 3600_000;

/*
  ── REAL MAIL AND SIMULATOR MAIL ──────────────────────────────────────────────────────
  Every recipient row keeps a mask of its address (`xx***@domain`) with the domain whole, so
  the SES mailbox simulator (`...@simulator.amazonses.com`, `isSimulatorAddress`) can be told
  apart from a real mailbox without ever reading an address. SES answers simulator mail with
  genuine Delivery, Bounce and Complaint events, which is why QA's certification runs showed
  a 4% bounce rate: every one of those bounces was `bounce@simulator...` doing its job. AWS
  does not count simulator mail toward an account's sending quota or its bounce and complaint
  metrics, so neither does this console.

    SES        provider "ses", a real mailbox. The only stream whose rates SES judges us by.
    SIMULATOR  the SES mailbox simulator. Real SES events, but test mail.
    LOG        the log transport (LOCAL, DEV, QA, UAT): accepted by nothing, delivered nowhere.
    NONE       never handed to a provider (skipped, pending, failed before the send).
*/
const SIMULATOR_MASK = '%@simulator.amazonses.com';
export const STREAM_SQL = Prisma.sql`(CASE
  WHEN lower(r."destinationMask") LIKE ${SIMULATOR_MASK} THEN 'SIMULATOR'
  WHEN r.provider = 'ses' THEN 'SES'
  WHEN r.provider IS NOT NULL THEN 'LOG'
  ELSE 'NONE' END)`;
export type MailStream = 'SES' | 'SIMULATOR' | 'LOG' | 'NONE';

/**
 * The review levels Amazon SES publishes for an account: under review at a 5% bounce rate or a
 * 0.1% complaint rate, and sending may be paused at 10% and 0.5%. SES counts HARD bounces only,
 * over the whole account (ticket mail too) and over a recent representative volume, not a fixed
 * calendar window. So these are a guide beside our own numbers, not SES's own figure.
 */
export const SES_THRESHOLDS = {
  bounceReview: 0.05,
  bouncePause: 0.1,
  complaintReview: 0.001,
  complaintPause: 0.005,
} as const;

/** Below this many emails a rate swings on one message; the console says so. */
export const SMALL_SAMPLE = 200;

/** One campaign's figures. Counts of recipient rows; never an address. */
export interface AdminCampaignStats {
  /** Everybody the audience resolved to, skipped ones included. */
  recipients: number;
  /** Left out for consent or a suppression. Never sent. */
  skipped: number;
  /** Still owed a send attempt. */
  pending: number;
  /** Accepted by the provider (`acceptedAt` set): the denominator of every rate. */
  sent: number;
  /** The provider reported delivery (complaints and unsubscribes were delivered first). */
  delivered: number;
  bounced: number;
  complained: number;
  unsubscribed: number;
  failed: number;
  /** Of `sent`, how many went to the SES mailbox simulator. */
  simulatorSent: number;
  /** Of `sent`, how many only went to the log transport. */
  logSent: number;
  /** People who clicked at least one link (our own redirect). Opens are not tracked. */
  uniqueClicks: number;
}

const EMPTY_STATS: AdminCampaignStats = {
  recipients: 0,
  skipped: 0,
  pending: 0,
  sent: 0,
  delivered: 0,
  bounced: 0,
  complained: 0,
  unsubscribed: 0,
  failed: 0,
  simulatorSent: 0,
  logSent: 0,
  uniqueClicks: 0,
};

/** Recipient counts per stream for the overview cards. */
export interface StreamTotals {
  recipients: number;
  skipped: number;
  pending: number;
  sent: number;
  delivered: number;
  bounced: number;
  complained: number;
  unsubscribed: number;
  failed: number;
}
const STREAM_KEYS: (keyof StreamTotals)[] = [
  'recipients',
  'skipped',
  'pending',
  'sent',
  'delivered',
  'bounced',
  'complained',
  'unsubscribed',
  'failed',
];

export interface HealthWindow {
  days: number;
  /** Messages the provider accepted in the window: the denominator. */
  accepted: number;
  /** Permanent bounces (and bounces whose kind was not recorded, counted as permanent). */
  hardBounced: number;
  /** Temporary bounces: a full mailbox, a server that said "later". SES does not count these. */
  softBounced: number;
  complained: number;
  hardBounceRate: number | null;
  complaintRate: number | null;
}

/** Campaign fields staff may see. No content blocks, no reply-to address, no recipients. */
const LIST_SELECT = {
  id: true,
  organizationId: true,
  name: true,
  subject: true,
  purpose: true,
  templateKey: true,
  eventId: true,
  audience: true,
  status: true,
  scheduledAt: true,
  startedAt: true,
  completedAt: true,
  cancelledAt: true,
  pausedReason: true,
  failureReason: true,
  createdAt: true,
} satisfies Prisma.CampaignSelect;

/** Only these fields of a campaign history entry are shown; anything else stays in the table. */
const HISTORY_FIELDS = ['from', 'to', 'action', 'reason', 'accepted', 'simulator'] as const;
/** Campaign-level history. Per-recipient events (delivered, bounced) are counted, not listed. */
const HISTORY_TYPES = ['STATUS_CHANGED', 'PAUSED_BY_SYSTEM', 'TEST_SENT'];

/** An organizer-name search reaches at most this many organizers. */
export const ORGANIZER_MATCH_LIMIT = 500;

export interface AdminCampaignQuery {
  q?: string;
  status?: string;
  organizationId?: string;
  country?: string;
  type?: string;
  from?: string;
  to?: string;
  sort?: AdminCampaignSort;
  dir?: 'asc' | 'desc';
  page: number;
  pageSize: number;
}

/**
 * Who a campaign is for, as staff may see it: the kinds of people, how many events, the cities,
 * and whether a saved segment was used. Never a person.
 */
export function audienceSummary(audience: unknown): {
  sources: string[];
  eventCount: number;
  cities: string[];
  savedSegment: boolean;
} {
  const a = (audience && typeof audience === 'object' ? audience : {}) as Record<string, unknown>;
  const list = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  return {
    sources: list(a.sources).filter((s) => (AUDIENCE_SOURCES as readonly string[]).includes(s)),
    eventCount: list(a.eventIds).length,
    cities: list(a.cities).slice(0, 20),
    savedSegment: typeof a.savedSegmentId === 'string' && a.savedSegmentId.length > 0,
  };
}

/** A send error as stored is already address-free (`sendErrorSummary`); this makes sure. */
export function safeReason(reason: string | null | undefined): string | null {
  if (!reason) return null;
  return reason.replace(/[^\s@<>]+@[^\s@<>]+/g, '[address]').slice(0, 300);
}

function rate(part: number, whole: number): number | null {
  return whole > 0 ? part / whole : null;
}

/**
 * Platform oversight of organizer campaigns: what is going out under our name, how mailbox
 * providers are taking it, and a brake.
 *
 * Read-only apart from `pause` and `release`. No recipient, no address, no message body is
 * returned: staff see what an organizer sees about a campaign and the platform-wide rates,
 * nothing more.
 */
@Injectable()
export class CampaignAdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** The list's `where`. Every part narrows in the database, never on the fetched page. */
  async listWhere(
    q: Omit<AdminCampaignQuery, 'page' | 'pageSize'>,
  ): Promise<Prisma.CampaignWhereInput> {
    const parts: Prisma.CampaignWhereInput[] = [];
    if (q.status) parts.push({ status: q.status as never });
    if (q.organizationId) parts.push({ organizationId: q.organizationId });
    if (q.type) parts.push({ templateKey: q.type });
    /*
      Campaign has no relation to Organization in the schema, so a country or an organizer name
      is turned into organizer ids first. A country is where the organizer is REGISTERED, the
      same column and the same spellings the organizer list filters on.
    */
    if (q.country) {
      const orgs = await this.prisma.organization.findMany({
        where: countryWhere('organizers', q.country) as Prisma.OrganizationWhereInput,
        select: { id: true },
      });
      parts.push({ organizationId: { in: orgs.map((o) => o.id) } });
    }
    const text = q.q?.trim();
    if (text) {
      const orgs = await this.prisma.organization.findMany({
        where: { name: { contains: text, mode: 'insensitive' } },
        select: { id: true },
        take: ORGANIZER_MATCH_LIMIT,
      });
      parts.push({
        OR: [
          { id: text },
          { name: { contains: text, mode: 'insensitive' } },
          { subject: { contains: text, mode: 'insensitive' } },
          ...(orgs.length ? [{ organizationId: { in: orgs.map((o) => o.id) } }] : []),
        ],
      });
    }
    /*
      The day window is on when the campaign goes out: when it started, else when it is
      scheduled for, else (a draft, a cancelled schedule) when it was created. The same date the
      list's "When" column shows.
    */
    const range = dayRangeWhere(q.from, q.to);
    if (range) {
      parts.push({
        OR: [
          { startedAt: range },
          { startedAt: null, scheduledAt: range },
          { startedAt: null, scheduledAt: null, createdAt: range },
        ],
      });
    }
    return parts.length ? { AND: parts } : {};
  }

  static orderBy(
    sort: AdminCampaignSort,
    dir: 'asc' | 'desc',
  ): Prisma.CampaignOrderByWithRelationInput[] {
    // A date that is not set yet sorts last either way, and the id keeps pages stable.
    const first: Prisma.CampaignOrderByWithRelationInput =
      sort === 'scheduled'
        ? { scheduledAt: { sort: dir, nulls: 'last' } }
        : sort === 'started'
          ? { startedAt: { sort: dir, nulls: 'last' } }
          : sort === 'name'
            ? { name: dir }
            : sort === 'status'
              ? { status: dir }
              : { createdAt: dir };
    return [first, { id: dir }];
  }

  async list(q: AdminCampaignQuery) {
    const where = await this.listWhere(q);
    const [total, rows] = await Promise.all([
      this.prisma.campaign.count({ where }),
      this.prisma.campaign.findMany({
        where,
        orderBy: CampaignAdminService.orderBy(q.sort ?? 'created', q.dir ?? 'desc'),
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
        select: LIST_SELECT,
      }),
    ]);
    const eventIds = [...new Set(rows.map((r) => r.eventId).filter((x): x is string => !!x))];
    const [orgs, events, stats] = await Promise.all([
      this.prisma.organization.findMany({
        where: { id: { in: [...new Set(rows.map((r) => r.organizationId))] } },
        select: { id: true, name: true, registeredCountry: true },
      }),
      eventIds.length
        ? this.prisma.event.findMany({
            where: { id: { in: eventIds } },
            select: { id: true, title: true },
          })
        : Promise.resolve([] as { id: string; title: string }[]),
      this.statsFor(rows.map((r) => r.id)),
    ]);
    const org = new Map(orgs.map((o) => [o.id, o]));
    const event = new Map(events.map((e) => [e.id, e.title]));
    return {
      total,
      page: q.page,
      pageSize: q.pageSize,
      totalPages: Math.max(1, Math.ceil(total / q.pageSize)),
      items: rows.map(({ audience, failureReason, ...r }) => ({
        ...r,
        failureReason: safeReason(failureReason),
        audience: audienceSummary(audience),
        organizationName: org.get(r.organizationId)?.name ?? null,
        organizationCountry: org.get(r.organizationId)?.registeredCountry ?? null,
        eventTitle: r.eventId ? (event.get(r.eventId) ?? null) : null,
        stats: stats.get(r.id) ?? { ...EMPTY_STATS },
      })),
    };
  }

  /**
   * Live figures for these campaigns, from the recipient rows.
   *
   * Not `Campaign.counters`: the worker refreshes those only while a campaign is SENDING, so a
   * bounce or complaint that arrives after it finished never reaches them. One grouped query for
   * the page, on the (campaignId, status) index.
   */
  async statsFor(ids: string[]): Promise<Map<string, AdminCampaignStats>> {
    const out = new Map<string, AdminCampaignStats>();
    if (ids.length === 0) return out;
    const [rows, clicks] = await Promise.all([
      this.prisma.$queryRaw<Record<string, unknown>[]>`
        SELECT r."campaignId",
          count(*)::int AS recipients,
          count(*) FILTER (WHERE r.status IN ('SKIPPED_CONSENT', 'SKIPPED_SUPPRESSED'))::int AS skipped,
          count(*) FILTER (WHERE r.status IN ('PENDING', 'QUEUED'))::int AS pending,
          count(r."acceptedAt")::int AS sent,
          count(r."deliveredAt")::int AS delivered,
          count(*) FILTER (WHERE r.status = 'BOUNCED')::int AS bounced,
          count(*) FILTER (WHERE r.status = 'COMPLAINED')::int AS complained,
          count(*) FILTER (WHERE r.status = 'UNSUBSCRIBED')::int AS unsubscribed,
          count(*) FILTER (WHERE r.status = 'FAILED')::int AS failed,
          count(*) FILTER (WHERE r."acceptedAt" IS NOT NULL AND ${STREAM_SQL} = 'SIMULATOR')::int AS "simulatorSent",
          count(*) FILTER (WHERE r."acceptedAt" IS NOT NULL AND ${STREAM_SQL} = 'LOG')::int AS "logSent"
        FROM "CampaignRecipient" r
        WHERE r."campaignId" = ANY(${ids}::text[])
        GROUP BY r."campaignId"`,
      this.prisma.$queryRaw<{ campaignId: string; n: number }[]>`
        SELECT "campaignId", count(DISTINCT "recipientId")::int AS n
        FROM "CampaignClick" WHERE "campaignId" = ANY(${ids}::text[])
        GROUP BY "campaignId"`,
    ]);
    const clicked = new Map(clicks.map((c) => [c.campaignId, Number(c.n)]));
    for (const row of rows) {
      const stats = { ...EMPTY_STATS };
      for (const k of Object.keys(stats) as (keyof AdminCampaignStats)[]) {
        stats[k] = Number(row[k] ?? 0);
      }
      const id = String(row.campaignId);
      stats.uniqueClicks = clicked.get(id) ?? 0;
      out.set(id, stats);
    }
    return out;
  }

  /**
   * The cards above the list: every campaign by status, and every email by what happened to
   * it, split into real mail and simulator mail. All time, all organizers.
   */
  async overview(now = new Date()) {
    const [statuses, streams] = await Promise.all([
      this.prisma.campaign.groupBy({ by: ['status'], _count: { _all: true } }),
      this.prisma.$queryRaw<(Record<string, unknown> & { stream: MailStream })[]>`
        SELECT ${STREAM_SQL} AS stream,
          count(*)::int AS recipients,
          count(*) FILTER (WHERE r.status IN ('SKIPPED_CONSENT', 'SKIPPED_SUPPRESSED'))::int AS skipped,
          count(*) FILTER (WHERE r.status IN ('PENDING', 'QUEUED'))::int AS pending,
          count(r."acceptedAt")::int AS sent,
          count(r."deliveredAt")::int AS delivered,
          count(*) FILTER (WHERE r.status = 'BOUNCED')::int AS bounced,
          count(*) FILTER (WHERE r.status = 'COMPLAINED')::int AS complained,
          count(*) FILTER (WHERE r.status = 'UNSUBSCRIBED')::int AS unsubscribed,
          count(*) FILTER (WHERE r.status = 'FAILED')::int AS failed
        FROM "CampaignRecipient" r
        GROUP BY 1`,
    ]);
    const byStatus: Record<string, number> = {};
    for (const g of statuses) byStatus[g.status] = g._count._all;
    const blank = (): StreamTotals =>
      Object.fromEntries(STREAM_KEYS.map((k) => [k, 0])) as unknown as StreamTotals;
    const emails: Record<MailStream, StreamTotals> = {
      SES: blank(),
      SIMULATOR: blank(),
      LOG: blank(),
      NONE: blank(),
    };
    for (const row of streams) {
      const target = emails[row.stream] ?? emails.NONE;
      for (const k of STREAM_KEYS) target[k] += Number(row[k] ?? 0);
    }
    return {
      campaigns: {
        total: Object.values(byStatus).reduce((a, b) => a + b, 0),
        byStatus,
      },
      emails,
      generatedAt: now.toISOString(),
    };
  }

  /**
   * Bounce and complaint rates of campaign mail, over messages ACCEPTED in the window, kept
   * apart by stream (see the top of this file). Only the SES stream is compared with SES's
   * review levels; the simulator's figures are shown so a certification run is visible, never
   * as a warning.
   *
   * A recipient's status is its LAST state (a complaint overwrites a bounce), so bounces are
   * read from the bounce events too: permanent ones are what SES counts. A bounce whose kind was
   * never recorded is counted as permanent, the cautious way round.
   */
  async health(now = new Date()) {
    const since30 = new Date(now.getTime() - 30 * DAY_MS);
    const since7 = new Date(now.getTime() - 7 * DAY_MS);
    const rows = await this.prisma.$queryRaw<(Record<string, unknown> & { stream: MailStream })[]>`
      SELECT stream,
        count(*)::int AS a30,
        count(*) FILTER (WHERE bounced AND NOT soft)::int AS h30,
        count(*) FILTER (WHERE soft)::int AS s30,
        count(*) FILTER (WHERE complained)::int AS c30,
        count(*) FILTER (WHERE "acceptedAt" >= ${since7})::int AS a7,
        count(*) FILTER (WHERE bounced AND NOT soft AND "acceptedAt" >= ${since7})::int AS h7,
        count(*) FILTER (WHERE soft AND "acceptedAt" >= ${since7})::int AS s7,
        count(*) FILTER (WHERE complained AND "acceptedAt" >= ${since7})::int AS c7
      FROM (
        SELECT ${STREAM_SQL} AS stream, r."acceptedAt",
          (r.status = 'BOUNCED' OR EXISTS (
            SELECT 1 FROM "CampaignEvent" e WHERE e."recipientId" = r.id AND e.type = 'BOUNCED'
          )) AS bounced,
          (EXISTS (
            SELECT 1 FROM "CampaignEvent" e
            WHERE e."recipientId" = r.id AND e.type = 'BOUNCED'
              AND coalesce(e.detail->>'failureCode', '') NOT IN ('', 'Permanent')
          ) AND NOT EXISTS (
            SELECT 1 FROM "CampaignEvent" e
            WHERE e."recipientId" = r.id AND e.type = 'BOUNCED'
              AND e.detail->>'failureCode' = 'Permanent'
          )) AS soft,
          (r.status = 'COMPLAINED' OR EXISTS (
            SELECT 1 FROM "CampaignEvent" e WHERE e."recipientId" = r.id AND e.type = 'COMPLAINED'
          )) AS complained
        FROM "CampaignRecipient" r
        WHERE r."acceptedAt" >= ${since30} AND r."acceptedAt" <= ${now}
      ) x
      GROUP BY stream`;
    const window = (stream: MailStream, days: 7 | 30): HealthWindow => {
      const r = rows.find((x) => x.stream === stream);
      const n = (k: string) => Number(r?.[`${k}${days}`] ?? 0);
      const accepted = n('a');
      return {
        days,
        accepted,
        hardBounced: n('h'),
        softBounced: n('s'),
        complained: n('c'),
        hardBounceRate: rate(n('h'), accepted),
        complaintRate: rate(n('c'), accepted),
      };
    };
    const sending = await this.prisma.campaign.count({
      where: { status: { in: ['QUEUED', 'SENDING'] } },
    });
    return {
      real: [window('SES', 7), window('SES', 30)],
      simulator: [window('SIMULATOR', 7), window('SIMULATOR', 30)],
      logOnly: [window('LOG', 7), window('LOG', 30)].map((w) => ({
        days: w.days,
        accepted: w.accepted,
      })),
      thresholds: SES_THRESHOLDS,
      smallSample: SMALL_SAMPLE,
      campaignsInFlight: sending,
      generatedAt: now.toISOString(),
    };
  }

  /**
   * One campaign for staff: what it is, who it was for (as a definition), what happened to its
   * mail, why anything failed, and its own status history. No address, no content blocks, no
   * reply-to address, and no per-recipient line: a recipient is a count here.
   */
  async detail(campaignId: string) {
    const c = await this.prisma.campaign.findUnique({
      where: { id: campaignId },
      select: {
        ...LIST_SELECT,
        previewText: true,
        senderName: true,
        timezone: true,
        quietHours: true,
        locale: true,
        confirmedAt: true,
        queuedAt: true,
        updatedAt: true,
      },
    });
    if (!c)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Campaign not found.', HttpStatus.NOT_FOUND);
    const [org, event, stats, failures, bounces, history] = await Promise.all([
      this.prisma.organization.findUnique({
        where: { id: c.organizationId },
        select: { id: true, name: true, registeredCountry: true },
      }),
      c.eventId
        ? this.prisma.event.findUnique({
            where: { id: c.eventId },
            select: { id: true, title: true },
          })
        : Promise.resolve(null),
      this.statsFor([c.id]),
      this.prisma.campaignRecipient.groupBy({
        by: ['lastError'],
        where: { campaignId: c.id, status: 'FAILED' },
        _count: { _all: true },
      }),
      this.prisma.$queryRaw<{ code: string | null; n: number }[]>`
        SELECT e.detail->>'failureCode' AS code, count(DISTINCT e."recipientId")::int AS n
        FROM "CampaignEvent" e
        WHERE e."campaignId" = ${c.id} AND e.type = 'BOUNCED'
        GROUP BY 1`,
      this.prisma.campaignEvent.findMany({
        where: { campaignId: c.id, recipientId: null, type: { in: HISTORY_TYPES } },
        orderBy: { occurredAt: 'desc' },
        take: 100,
        select: { id: true, type: true, actorUserId: true, detail: true, occurredAt: true },
      }),
    ]);
    const { audience, failureReason, ...rest } = c;
    const bounceCount = (match: (code: string | null) => boolean) =>
      bounces.filter((b) => match(b.code)).reduce((a, b) => a + Number(b.n), 0);
    return {
      ...rest,
      failureReason: safeReason(failureReason),
      audience: audienceSummary(audience),
      organization: org,
      event,
      stats: stats.get(c.id) ?? { ...EMPTY_STATS },
      bounceKinds: {
        permanent: bounceCount((code) => code === 'Permanent'),
        temporary: bounceCount((code) => !!code && code !== 'Permanent'),
        unknown: bounceCount((code) => !code),
      },
      failureReasons: failures
        .map((f) => ({
          reason: safeReason(f.lastError) ?? 'No reason recorded',
          count: f._count._all,
        }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 10),
      history: history.map((h) => {
        const d = (h.detail && typeof h.detail === 'object' ? h.detail : {}) as Record<
          string,
          unknown
        >;
        const detail: Record<string, string | boolean | null> = {};
        for (const k of HISTORY_FIELDS) {
          const v = d[k];
          if (typeof v === 'string') detail[k] = safeReason(v);
          else if (typeof v === 'boolean') detail[k] = v;
        }
        return {
          id: h.id,
          type: h.type,
          // Whether a person did it, not who: the audit log on the page names staff, and an
          // organizer's team member is not somebody this page needs to name.
          byPerson: !!h.actorUserId,
          detail,
          occurredAt: h.occurredAt,
        };
      }),
    };
  }

  /** Stop a campaign. Only an admin can resume what an admin paused (the organizer cannot). */
  async pause(actorUserId: string, campaignId: string, reason: string, ip?: string | null) {
    const c = await this.prisma.campaign.findUnique({ where: { id: campaignId } });
    if (!c)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Campaign not found.', HttpStatus.NOT_FOUND);
    // A scheduled campaign is paused by cancelling its schedule: back to draft, so it cannot fire.
    const action = c.status === 'SCHEDULED' ? CampaignAction.UNSCHEDULE : CampaignAction.PAUSE;
    const r = transition(c.status as CampaignStatus, action);
    if (!r.ok) {
      throw new AppException(ErrorCodes.CAMPAIGN_TRANSITION_INVALID, r.reason, HttpStatus.CONFLICT);
    }
    const moved = await this.prisma.campaign.updateMany({
      where: { id: c.id, status: c.status, version: c.version },
      data: {
        status: r.to as never,
        pausedReason: 'ADMIN',
        ...(action === CampaignAction.UNSCHEDULE ? { scheduledAt: null, confirmedAt: null } : {}),
        version: { increment: 1 },
      },
    });
    if (moved.count !== 1) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'The campaign changed while you were looking at it. Reload and try again.',
        HttpStatus.CONFLICT,
      );
    }
    await this.prisma.campaignEvent.create({
      data: {
        campaignId: c.id,
        type: 'STATUS_CHANGED',
        actorUserId,
        detail: {
          from: c.status,
          to: r.to,
          action: 'ADMIN_PAUSE',
          reason,
        } as Prisma.InputJsonValue,
      },
    });
    await this.audit.record({
      actorUserId,
      organizationId: c.organizationId,
      action: 'CAMPAIGN_PAUSED_BY_ADMIN',
      entityType: 'Campaign',
      entityId: c.id,
      metadata: { from: c.status, to: r.to, reason },
      ip: ip ?? null,
    });
    return { id: c.id, status: r.to };
  }

  /** Lift an admin pause. A paused campaign goes back to QUEUED; an unscheduled one stays a draft. */
  async release(actorUserId: string, campaignId: string, ip?: string | null) {
    const c = await this.prisma.campaign.findUnique({ where: { id: campaignId } });
    if (!c)
      throw new AppException(ErrorCodes.NOT_FOUND, 'Campaign not found.', HttpStatus.NOT_FOUND);
    if (c.pausedReason !== 'ADMIN') {
      throw new AppException(
        ErrorCodes.CAMPAIGN_TRANSITION_INVALID,
        'This campaign was not paused by ETicketsGo.',
        HttpStatus.CONFLICT,
      );
    }
    const resume = c.status === 'PAUSED';
    const to = resume ? transition(c.status as CampaignStatus, CampaignAction.RESUME) : null;
    if (to && !to.ok) {
      throw new AppException(
        ErrorCodes.CAMPAIGN_TRANSITION_INVALID,
        to.reason,
        HttpStatus.CONFLICT,
      );
    }
    const moved = await this.prisma.campaign.updateMany({
      where: { id: c.id, status: c.status, version: c.version },
      data: {
        pausedReason: null,
        ...(to && to.ok ? { status: to.to as never } : {}),
        version: { increment: 1 },
      },
    });
    if (moved.count !== 1) {
      throw new AppException(
        ErrorCodes.CONFLICT,
        'The campaign changed while you were looking at it. Reload and try again.',
        HttpStatus.CONFLICT,
      );
    }
    await this.audit.record({
      actorUserId,
      organizationId: c.organizationId,
      action: 'CAMPAIGN_RELEASED_BY_ADMIN',
      entityType: 'Campaign',
      entityId: c.id,
      metadata: { from: c.status, to: to && to.ok ? to.to : c.status },
      ip: ip ?? null,
    });
    return { id: c.id, status: to && to.ok ? to.to : c.status };
  }
}
