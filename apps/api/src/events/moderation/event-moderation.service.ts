import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { isLocale, DEFAULT_LOCALE, type Locale } from '@eticketsgo/i18n';
import { PrismaService } from '../../prisma/prisma.service';
import {
  EVENT_VERSION_SELECT,
  approvedVersionRecord,
  readApprovedVersion,
  toEventVersion,
  versionRevision,
  type ApprovedVersionRecord,
  type EventVersion,
} from './event-version';
import { diffEventVersions, reviewedChanges, type EventChange } from './event-diff';
import { formatChange, type FormattedChange } from './change-format';

type Db = PrismaService | Prisma.TransactionClient;

/** How many changes the reviewer's email lists one per line; the rest are counted. */
export const EMAIL_CHANGE_LIMIT = 8;
const EXCERPT = 400;

/** A change as an email payload carries it: long text cut down, its real length kept. */
export function compactForEmail(
  c: EventChange,
): EventChange & { lengths?: { before: number; after: number } } {
  if (c.valueType !== 'longText') return c;
  const cut = (v: unknown) =>
    typeof v === 'string' && v.length > EXCERPT ? v.slice(0, EXCERPT) : v;
  return {
    ...c,
    before: cut(c.before),
    after: cut(c.after),
    lengths: {
      before: typeof c.before === 'string' ? c.before.length : 0,
      after: typeof c.after === 'string' ? c.after.length : 0,
    },
  };
}

/** Audit actions after which the event's content is what was approved. */
export const APPROVAL_ACTIONS = ['EVENT_APPROVED', 'EVENT_AUTO_APPROVED', 'EVENT_STATUS_CHANGED'];
/** Audit actions that put an event in front of a reviewer. */
export const SUBMISSION_ACTIONS = ['EVENT_SUBMITTED_FOR_REVIEW', 'EVENT_RESUME_SENT_FOR_REVIEW'];

/**
 * What kind of review a submission asks for. The reviewer's email and the console lead with it.
 *
 *  - NEW: never approved before.
 *  - CHANGES: approved before, changed, and sent back (e.g. after a rejection of its changes).
 *  - RESUME: a paused event asking to go back on sale with nothing reviewable changed.
 *  - RESUME_WITH_CHANGES: a paused event, changed while paused, asking to go back on sale.
 */
export type ReviewKind = 'NEW' | 'CHANGES' | 'RESUME' | 'RESUME_WITH_CHANGES';

/**
 * What the last approval left behind:
 *  - `recorded`: the approved version is on file, so changes can be listed value by value;
 *  - `not_kept`: approved before versions were recorded (before this feature), so only the
 *    field names the audit log wrote are known. Nothing is reconstructed or guessed;
 *  - `none`: never approved.
 */
export type BaselineState = 'recorded' | 'not_kept' | 'none';

export interface Baseline {
  state: BaselineState;
  approvedAt: Date | null;
  approvedByUserId: string | null;
  action: string | null;
  record: ApprovedVersionRecord | null;
}

function isApprovalRow(row: { action: string; metadata: unknown }): boolean {
  if (row.action !== 'EVENT_STATUS_CHANGED') return true;
  const m = (row.metadata ?? {}) as Record<string, unknown>;
  return m.status === 'PUBLISHED';
}

/**
 * The moderation view of an event: the version a reviewer approves, the one they approved
 * last, and what changed between them.
 *
 * Reads the audit log; never writes outside the caller's own audit rows (see the metadata
 * helpers below, which callers put into the rows they already write).
 */
@Injectable()
export class EventModerationService {
  constructor(private readonly prisma: PrismaService) {}

  /** The event as it is now, as a version, with its revision. Null if the event is gone. */
  async current(
    eventId: string,
    db: Db = this.prisma,
  ): Promise<{ version: EventVersion; revision: string } | null> {
    const row = await db.event.findUnique({ where: { id: eventId }, select: EVENT_VERSION_SELECT });
    if (!row) return null;
    const version = toEventVersion(row);
    return { version, revision: versionRevision(version) };
  }

  /** For an approval's audit row: the exact version approved. */
  approvalMetadata(version: EventVersion): { approvedVersion: ApprovedVersionRecord } {
    return { approvedVersion: approvedVersionRecord(version) };
  }

  /** For a pause's audit row: the version paused, so a resume can tell what changed since. */
  pauseMetadata(version: EventVersion): { pausedVersion: ApprovedVersionRecord } {
    return { pausedVersion: approvedVersionRecord(version) };
  }

  /** The last approval and the version it recorded, if it recorded one. */
  async baseline(eventId: string, db: Db = this.prisma): Promise<Baseline> {
    const rows = await db.auditLog.findMany({
      where: { entityType: 'Event', entityId: eventId, action: { in: APPROVAL_ACTIONS } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 25,
      select: { action: true, metadata: true, createdAt: true, actorUserId: true },
    });
    const last = rows.find(isApprovalRow);
    if (!last)
      return {
        state: 'none',
        approvedAt: null,
        approvedByUserId: null,
        action: null,
        record: null,
      };
    const record = readApprovedVersion(last.metadata);
    return {
      state: record ? 'recorded' : 'not_kept',
      approvedAt: last.createdAt,
      approvedByUserId: last.actorUserId,
      action: last.action,
      record,
    };
  }

  /** The version the current pause recorded, when it recorded one. */
  async pausedVersion(eventId: string, db: Db = this.prisma): Promise<EventVersion | null> {
    const row = await db.auditLog.findFirst({
      where: { entityType: 'Event', entityId: eventId, action: 'EVENT_PAUSED' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { metadata: true },
    });
    const m = (row?.metadata ?? {}) as Record<string, unknown>;
    return readApprovedVersion({ approvedVersion: m.pausedVersion })?.version ?? null;
  }

  /**
   * Whether resuming this paused event needs a reviewer.
   *
   * Compared with the version the pause recorded, so it covers tickets, shows, add-ons and
   * bundles as well as the event's own fields - the ones `update` used to be the only judge of.
   * A change made and then undone is no change. Images never count (owner's decision).
   *
   * A pause from before versions were recorded has nothing to compare with; then the flag the
   * edit path sets is the answer, exactly as before.
   */
  async resumeNeedsReview(
    eventId: string,
    flag: boolean,
    db: Db = this.prisma,
  ): Promise<{ needsReview: boolean; changes: EventChange[] }> {
    const paused = await this.pausedVersion(eventId, db);
    const now = await this.current(eventId, db);
    if (!paused || !now) return { needsReview: flag, changes: [] };
    const changes = reviewedChanges(diffEventVersions(paused, now.version));
    return { needsReview: changes.length > 0, changes };
  }

  /** What a submission is, for the email and the console. */
  async kindFor(
    eventId: string,
    from: 'DRAFT' | 'PAUSED',
    db: Db = this.prisma,
  ): Promise<ReviewKind> {
    const base = await this.baseline(eventId, db);
    if (from === 'DRAFT') return base.state === 'none' ? 'NEW' : 'CHANGES';
    const changes = await this.changesSinceApproval(eventId, db);
    if (changes && reviewedChanges(changes).length > 0) return 'RESUME_WITH_CHANGES';
    if (changes) return 'RESUME';
    // No approved copy to compare with: judge by what the pause recorded, else the flag.
    const paused = await this.resumeNeedsReview(eventId, false, db);
    if (paused.needsReview) return 'RESUME_WITH_CHANGES';
    const flagged = await db.event.findUnique({
      where: { id: eventId },
      select: { needsReviewOnResume: true },
    });
    return flagged?.needsReviewOnResume ? 'RESUME_WITH_CHANGES' : 'RESUME';
  }

  /** Every change since the last approval, or null when no approved version is on file. */
  async changesSinceApproval(eventId: string, db: Db = this.prisma): Promise<EventChange[] | null> {
    const base = await this.baseline(eventId, db);
    if (!base.record) return null;
    const now = await this.current(eventId, db);
    if (!now) return null;
    return diffEventVersions(base.record.version, now.version);
  }

  /**
   * Fields the audit log named as edited since the last approval. For an event whose approved
   * version was never recorded, this is everything that is known: names, never values.
   */
  async recordedFieldsSince(
    eventId: string,
    since: Date | null,
    db: Db = this.prisma,
  ): Promise<string[]> {
    const rows = await db.auditLog.findMany({
      where: {
        entityType: 'Event',
        entityId: eventId,
        action: 'EVENT_EDITED_WHILE_PAUSED',
        ...(since ? { createdAt: { gt: since } } : {}),
      },
      select: { metadata: true },
    });
    const fields = new Set<string>();
    for (const r of rows) {
      const f = ((r.metadata ?? {}) as { fields?: unknown }).fields;
      if (Array.isArray(f)) f.forEach((x) => fields.add(String(x)));
    }
    return [...fields].sort();
  }

  /**
   * What the reviewer's email says about a submission: its kind, the statuses, and the changes
   * worth a line each (important ones first, at most `EMAIL_CHANGE_LIMIT`). Long text is cut to
   * an excerpt with its full length kept, so the payload stays small and the email can say how
   * long the text is; the full comparison is one click away in the console.
   */
  async notificationDetails(
    eventId: string,
    kind: ReviewKind,
    previousStatus: string,
    revision: string,
    db: Db = this.prisma,
  ) {
    const base = await this.baseline(eventId, db);
    const changes = base.record ? await this.changesSinceApproval(eventId, db) : null;
    const ordered = (changes ?? [])
      .map((c, i) => ({ c, i }))
      .sort((a, b) => Number(b.c.important) - Number(a.c.important) || a.i - b.i)
      .map(({ c }) => c);
    const shown = ordered.slice(0, EMAIL_CHANGE_LIMIT).map(compactForEmail);
    return {
      reviewKind: kind,
      previousStatus,
      submittedAt: new Date().toISOString(),
      revision,
      changeCount: changes?.length ?? null,
      changes: shown,
      moreChanges: Math.max(0, (changes?.length ?? 0) - shown.length),
      recordedFields:
        base.state === 'not_kept'
          ? await this.recordedFieldsSince(eventId, base.approvedAt, db)
          : [],
    };
  }

  /**
   * Everything the review screens need: the admin console's "Changes awaiting approval" panel
   * and the organizer's review status. Formatted in `locale`; organizer text is returned as
   * text, for the caller to escape when it renders.
   */
  async reviewState(eventId: string, locale: string = DEFAULT_LOCALE) {
    const loc: Locale = isLocale(locale) ? locale : DEFAULT_LOCALE;
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: {
        id: true,
        status: true,
        reviewNote: true,
        needsReviewOnResume: true,
        organizationId: true,
      },
    });
    if (!event) return null;
    const [now, base, submission, decision] = await Promise.all([
      this.current(eventId),
      this.baseline(eventId),
      this.prisma.auditLog.findFirst({
        where: { entityType: 'Event', entityId: eventId, action: { in: SUBMISSION_ACTIONS } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: {
          action: true,
          createdAt: true,
          metadata: true,
          actor: { select: { id: true, fullName: true } },
        },
      }),
      this.prisma.auditLog.findFirst({
        where: {
          entityType: 'Event',
          entityId: eventId,
          action: { in: ['EVENT_APPROVED', 'EVENT_REJECTED', 'EVENT_AUTO_APPROVED'] },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: {
          action: true,
          createdAt: true,
          metadata: true,
          actor: { select: { fullName: true } },
        },
      }),
    ]);
    if (!now) return null;

    const all = base.record ? diffEventVersions(base.record.version, now.version) : [];
    const reviewed = reviewedChanges(all);
    const subMeta = (submission?.metadata ?? {}) as Record<string, unknown>;
    const pending =
      event.status === 'PAUSED'
        ? await this.resumeNeedsReview(eventId, event.needsReviewOnResume)
        : null;
    const recordedFields =
      base.state === 'not_kept' ? await this.recordedFieldsSince(eventId, base.approvedAt) : [];
    const kind: ReviewKind | null =
      event.status === 'UNDER_REVIEW'
        ? ((subMeta.reviewKind as ReviewKind | undefined) ??
          (submission?.action === 'EVENT_RESUME_SENT_FOR_REVIEW'
            ? 'RESUME_WITH_CHANGES'
            : base.state === 'none'
              ? 'NEW'
              : 'CHANGES'))
        : null;
    const decMeta = (decision?.metadata ?? {}) as Record<string, unknown>;
    const fmt = (c: EventChange): EventChange & FormattedChange & { display: FormattedChange } => {
      const f = formatChange(loc, c);
      return { ...c, ...f, display: f };
    };

    return {
      eventId,
      status: event.status,
      revision: now.revision,
      kind,
      submission: submission
        ? {
            at: submission.createdAt.toISOString(),
            by: submission.actor
              ? { id: submission.actor.id, name: submission.actor.fullName }
              : null,
            previousStatus: (subMeta.previousStatus as string | undefined) ?? null,
            revision: (subMeta.revision as string | undefined) ?? null,
            /** The organizer changed the event after sending it; the panel shows the latest. */
            changedSinceSubmitted:
              typeof subMeta.revision === 'string' ? subMeta.revision !== now.revision : null,
          }
        : null,
      baseline: {
        state: base.state,
        approvedAt: base.approvedAt?.toISOString() ?? null,
        revision: base.record?.revision ?? null,
      },
      changeCount: all.length,
      reviewedChangeCount: reviewed.length,
      changes: all.map(fmt),
      recordedFields,
      /** Paused only: what would send it to review if resumed now. */
      pendingOnResume: pending
        ? { needsReview: pending.needsReview, changes: pending.changes.map(fmt) }
        : null,
      lastDecision: decision
        ? {
            decision:
              decision.action === 'EVENT_REJECTED'
                ? 'REJECTED'
                : decision.action === 'EVENT_AUTO_APPROVED'
                  ? 'AUTO_APPROVED'
                  : 'APPROVED',
            at: decision.createdAt.toISOString(),
            by: decision.actor?.fullName ?? null,
            note: typeof decMeta.note === 'string' && decMeta.note.trim() ? decMeta.note : null,
          }
        : null,
      /** The versions themselves, for side-by-side views (images, tickets). */
      approvedVersion: base.record?.version ?? null,
      currentVersion: now.version,
    };
  }
}
