import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { AppException, ErrorCodes } from '../common/errors';
import type { RequestUser } from '../common/decorators';
import { Role } from '@eticketsgo/shared-types';

/**
 * The commercial terms a settlement runs under, and who may change them.
 *
 * ── WHY THESE ARE NOT ENVIRONMENT VARIABLES ────────────────────────────────────────
 * The holding period and the minimum payout are terms, not deployment settings. They are
 * negotiated per organizer - a venue that sells out months ahead is not on the terms a
 * promoter with one show gets - and they change without a release. As env vars they were one
 * number for every organizer on the platform, changeable only by a deploy, with no record of
 * who changed it or when. Finance cannot work that way and neither can support.
 *
 * ── HOW A VALUE IS RESOLVED ────────────────────────────────────────────────────────
 * The organization's own row, then the platform row, then the environment default. Each
 * field resolves on its own: an override that changes only the hold does not pin the minimum
 * to whatever it happened to be the day somebody created the override.
 */
export interface EffectivePayoutSettings {
  /** Days after an event's last show before its revenue may be settled. */
  holdDays: number;
  /** Currency -> the smallest payout worth raising, in minor units. */
  minPayoutMinor: Record<string, number>;
  /** Whether the platform raises this organizer's settlements by itself. Off unless set. */
  autoGenerate: boolean;
  /** DAILY | WEEKLY | MONTHLY. */
  runFrequency: string;
  /** WEEKLY: ISO weekday 1-7. MONTHLY: day of month 1-28. */
  runAnchorDay: number;
  /** When this organization's run last happened. Read from its OWN row, never inherited. */
  lastRunAt: Date | null;
  /** Where each value came from, so an admin screen can say "inherited" rather than imply a choice. */
  source: { holdDays: SettingSource; minPayoutMinor: SettingSource; autoGenerate: SettingSource };
}

export type SettingSource = 'organization' | 'platform' | 'default';

/** What an admin may write. Null clears an override back to inherited. */
export interface PayoutSettingsInput {
  holdDays?: number | null;
  minPayoutMinor?: Record<string, number> | null;
  autoGenerate?: boolean | null;
  runFrequency?: string | null;
  runAnchorDay?: number | null;
  /** Why. Required when the holding period is shortened below the platform's (an early release). */
  reason?: string | null;
}

/** The longest holding period anybody may set, organizer or event. */
export const MAX_HOLD_DAYS = 30;
/** A reason must say something: "ok" is not an audit trail. */
const MIN_REASON_LENGTH = 10;

/** How often a settlement run comes round. */
export const RUN_FREQUENCIES = ['DAILY', 'WEEKLY', 'MONTHLY'] as const;

/** The environment default, used until somebody configures the platform row. */
const DEFAULT_HOLD_DAYS = 7;

@Injectable()
export class PayoutSettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
  ) {}

  private envHoldDays(): number {
    const raw = this.config?.get<number>('PAYOUT_HOLD_DAYS');
    return Number.isFinite(raw) ? Math.max(0, Number(raw)) : DEFAULT_HOLD_DAYS;
  }

  /**
   * The terms that apply to one organization right now.
   *
   * Reads both scopes in one query rather than two round trips, because this is on the path
   * of every settlement generate.
   */
  async effectiveFor(
    organizationId: string,
    client: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<EffectivePayoutSettings> {
    const rows = await client.payoutSetting.findMany({
      where: { OR: [{ organizationId }, { organizationId: null }] },
      select: {
        organizationId: true,
        holdDays: true,
        minPayoutMinor: true,
        autoGenerate: true,
        runFrequency: true,
        runAnchorDay: true,
        lastRunAt: true,
      },
    });
    const own = rows.find((row) => row.organizationId === organizationId);
    const platform = rows.find((row) => row.organizationId === null);

    const holdDays =
      own?.holdDays ?? platform?.holdDays ?? (this.envHoldDays() as number | null) ?? 0;
    const minimums = (own?.minPayoutMinor ?? platform?.minPayoutMinor ?? null) as Record<
      string,
      number
    > | null;

    return {
      holdDays: Math.max(0, holdDays),
      minPayoutMinor: normaliseMinimums(minimums),
      autoGenerate: own?.autoGenerate ?? platform?.autoGenerate ?? false,
      runFrequency: (own?.runFrequency ?? platform?.runFrequency ?? 'WEEKLY').toUpperCase(),
      runAnchorDay: own?.runAnchorDay ?? platform?.runAnchorDay ?? 1,
      /*
        The organization's OWN stamp, never the platform's. A shared cursor would mean the
        first organization swept each day stopped every other one from running.
      */
      lastRunAt: own?.lastRunAt ?? null,
      source: {
        holdDays:
          own?.holdDays != null
            ? 'organization'
            : platform?.holdDays != null
              ? 'platform'
              : 'default',
        minPayoutMinor:
          own?.minPayoutMinor != null
            ? 'organization'
            : platform?.minPayoutMinor != null
              ? 'platform'
              : 'default',
        autoGenerate:
          own?.autoGenerate != null
            ? 'organization'
            : platform?.autoGenerate != null
              ? 'platform'
              : 'default',
      },
    };
  }

  /** The stored rows, for an admin screen: the platform row and every override. */
  async list() {
    const rows = await this.prisma.payoutSetting.findMany({
      include: { organization: { select: { id: true, name: true } } },
      orderBy: [{ organizationId: 'asc' }],
    });
    return {
      environmentHoldDays: this.envHoldDays(),
      platform: rows.find((row) => row.organizationId === null) ?? null,
      organizations: rows.filter((row) => row.organizationId !== null),
    };
  }

  /**
   * Write the platform row, or one organization's override.
   *
   * Audited with the values before and after: these are commercial terms, and "who agreed to
   * a fourteen-day hold for this promoter" is a question somebody will ask months later.
   */
  async update(actor: RequestUser, organizationId: string | null, input: PayoutSettingsInput) {
    if (input.holdDays != null && (!Number.isInteger(input.holdDays) || input.holdDays < 0)) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'The holding period must be a whole number of days, or zero.',
        HttpStatus.BAD_REQUEST,
      );
    }
    if (input.holdDays != null && input.holdDays > MAX_HOLD_DAYS) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        `The holding period is 0 to ${MAX_HOLD_DAYS} days.`,
        HttpStatus.BAD_REQUEST,
      );
    }
    /*
      ── AN EARLY RELEASE IS A DECISION, NOT A SETTING ────────────────────────────────────
      An organizer's hold below the platform's lets their money be settled sooner than every
      other organizer's. That is a super admin's call, with a reason on the record - never a
      side effect of somebody tidying the terms screen.
    */
    const earlyRelease =
      organizationId != null &&
      input.holdDays != null &&
      input.holdDays < (await this.platformHoldDays());
    if (earlyRelease) this.assertEarlyReleaseAllowed(actor, input.reason);
    const minimums = input.minPayoutMinor === undefined ? undefined : input.minPayoutMinor;
    if (minimums) {
      for (const [currency, amount] of Object.entries(minimums)) {
        if (!/^[A-Za-z]{3}$/.test(currency)) {
          throw new AppException(
            ErrorCodes.VALIDATION_FAILED,
            `"${currency}" is not a currency code.`,
            HttpStatus.BAD_REQUEST,
          );
        }
        if (!Number.isInteger(amount) || amount < 0) {
          throw new AppException(
            ErrorCodes.VALIDATION_FAILED,
            `The minimum for ${currency.toUpperCase()} must be a whole number of minor units, or zero.`,
            HttpStatus.BAD_REQUEST,
          );
        }
      }
    }

    if (organizationId) {
      const organization = await this.prisma.organization.findUnique({
        where: { id: organizationId },
        select: { id: true },
      });
      if (!organization) {
        throw new AppException(
          ErrorCodes.NOT_FOUND,
          'Organization not found.',
          HttpStatus.NOT_FOUND,
        );
      }
    }

    const before = await this.prisma.payoutSetting.findFirst({
      where: { organizationId: organizationId ?? null },
    });

    if (input.runFrequency != null && !RUN_FREQUENCIES.includes(input.runFrequency as never)) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        `A settlement run is ${RUN_FREQUENCIES.join(', ')} - not "${input.runFrequency}".`,
        HttpStatus.BAD_REQUEST,
      );
    }
    if (
      input.runAnchorDay != null &&
      (!Number.isInteger(input.runAnchorDay) || input.runAnchorDay < 1)
    ) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'The run day is a whole number: 1 to 7 for weekly, 1 to 28 for monthly.',
        HttpStatus.BAD_REQUEST,
      );
    }
    if (input.runAnchorDay != null && input.runAnchorDay > 28) {
      /*
        Never the 29th to the 31st. A monthly run anchored to the 31st would skip February
        entirely, and nobody notices until an organizer asks where their money is.
      */
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'A monthly run day above 28 would skip February. Pick 1 to 28.',
        HttpStatus.BAD_REQUEST,
      );
    }

    const data = {
      holdDays: input.holdDays === undefined ? (before?.holdDays ?? null) : input.holdDays,
      autoGenerate:
        input.autoGenerate === undefined ? (before?.autoGenerate ?? null) : input.autoGenerate,
      runFrequency:
        input.runFrequency === undefined ? (before?.runFrequency ?? null) : input.runFrequency,
      runAnchorDay:
        input.runAnchorDay === undefined ? (before?.runAnchorDay ?? null) : input.runAnchorDay,
      minPayoutMinor:
        minimums === undefined
          ? ((before?.minPayoutMinor ?? Prisma.DbNull) as
              Prisma.InputJsonValue | typeof Prisma.DbNull)
          : minimums === null
            ? Prisma.DbNull
            : (normaliseMinimums(minimums) as Prisma.InputJsonValue),
      updatedByUserId: actor.id,
    };

    const saved = before
      ? await this.prisma.payoutSetting.update({ where: { id: before.id }, data })
      : await this.prisma.payoutSetting.create({ data: { ...data, organizationId } });

    await this.audit.record({
      actorUserId: actor.id,
      organizationId: organizationId ?? undefined,
      action: 'PAYOUT_SETTINGS_UPDATED',
      entityType: 'PayoutSetting',
      entityId: saved.id,
      metadata: {
        scope: organizationId ? 'organization' : 'platform',
        ...(earlyRelease ? { earlyRelease: true } : {}),
        ...(input.reason ? { reason: input.reason.trim() } : {}),
        before: {
          holdDays: before?.holdDays ?? null,
          minPayoutMinor: before?.minPayoutMinor ?? null,
          autoGenerate: before?.autoGenerate ?? null,
          runFrequency: before?.runFrequency ?? null,
          runAnchorDay: before?.runAnchorDay ?? null,
        },
        after: {
          holdDays: saved.holdDays,
          minPayoutMinor: saved.minPayoutMinor,
          autoGenerate: saved.autoGenerate,
          runFrequency: saved.runFrequency,
          runAnchorDay: saved.runAnchorDay,
        },
      },
    });
    return saved;
  }

  /** The platform's holding period: its row, else the environment default. */
  async platformHoldDays(
    client: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<number> {
    const platform = await client.payoutSetting.findFirst({
      where: { organizationId: null },
      select: { holdDays: true },
    });
    return Math.max(0, platform?.holdDays ?? this.envHoldDays());
  }

  private assertEarlyReleaseAllowed(actor: RequestUser, reason: string | null | undefined) {
    if (!actor.roles.includes(Role.SUPER_ADMIN)) {
      throw new AppException(
        ErrorCodes.FORBIDDEN,
        "Only a super admin may shorten a holding period below the platform's.",
        HttpStatus.FORBIDDEN,
        { reason: 'EARLY_RELEASE_NEEDS_SUPER_ADMIN' },
      );
    }
    if (!reason || reason.trim().length < MIN_REASON_LENGTH) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'Say why this money may be settled early. The reason is kept with the change.',
        HttpStatus.BAD_REQUEST,
        { reason: 'EARLY_RELEASE_NEEDS_REASON' },
      );
    }
  }

  /**
   * The holding period one event settles on, where it came from, and when its money becomes
   * payable: for the admin screen that changes it, so the change is made against the facts.
   */
  async eventHold(eventId: string) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: {
        id: true,
        title: true,
        organizationId: true,
        payoutHoldDays: true,
        payoutHoldReason: true,
        payoutHoldSetAt: true,
        sessions: { select: { endsAt: true }, orderBy: { endsAt: 'desc' }, take: 1 },
      },
    });
    if (!event) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Event not found.', HttpStatus.NOT_FOUND);
    }
    const [terms, platformHold] = await Promise.all([
      this.effectiveFor(event.organizationId),
      this.platformHoldDays(),
    ]);
    const holdDays = event.payoutHoldDays ?? terms.holdDays;
    const lastEnd = event.sessions[0]?.endsAt ?? null;
    return {
      eventId: event.id,
      eventTitle: event.title,
      holdDays,
      source: event.payoutHoldDays != null ? 'event' : 'terms',
      reason: event.payoutHoldReason,
      setAt: event.payoutHoldSetAt,
      organizerHoldDays: terms.holdDays,
      platformHoldDays: platformHold,
      earlyRelease: holdDays < platformHold,
      lastSessionEndsAt: lastEnd,
      payableFrom: lastEnd ? new Date(lastEnd.getTime() + holdDays * 86_400_000) : null,
      maxHoldDays: MAX_HOLD_DAYS,
    };
  }

  /**
   * One event's own holding period (0-30 days), or null to inherit the organizer's terms.
   *
   * Always with a reason, always audited with before and after. Shorter than the platform's
   * hold is an early release: super admin only. It moves the date the money may be settled and
   * nothing else - a payout that contains early-released money is still refused at "mark paid"
   * until the payment provider has settled every payment in it (see `PayoutsService.markPaid`).
   */
  async setEventHold(actor: RequestUser, eventId: string, holdDays: number | null, reason: string) {
    if (
      holdDays != null &&
      (!Number.isInteger(holdDays) || holdDays < 0 || holdDays > MAX_HOLD_DAYS)
    ) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        `The holding period is 0 to ${MAX_HOLD_DAYS} days, or none to use the organizer's.`,
        HttpStatus.BAD_REQUEST,
      );
    }
    if (!reason || reason.trim().length < MIN_REASON_LENGTH) {
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        "Say why this event's holding period is changing. The reason is kept with the change.",
        HttpStatus.BAD_REQUEST,
        { reason: 'HOLD_CHANGE_NEEDS_REASON' },
      );
    }
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { id: true, organizationId: true, payoutHoldDays: true, payoutHoldReason: true },
    });
    if (!event) {
      throw new AppException(ErrorCodes.NOT_FOUND, 'Event not found.', HttpStatus.NOT_FOUND);
    }
    const platformHold = await this.platformHoldDays();
    const earlyRelease = holdDays != null && holdDays < platformHold;
    if (earlyRelease) this.assertEarlyReleaseAllowed(actor, reason);

    const saved = await this.prisma.event.update({
      where: { id: eventId },
      data: {
        payoutHoldDays: holdDays,
        payoutHoldReason: holdDays == null ? null : reason.trim(),
        payoutHoldSetById: actor.id,
        payoutHoldSetAt: new Date(),
      },
      select: { id: true, payoutHoldDays: true, payoutHoldReason: true, payoutHoldSetAt: true },
    });
    await this.audit.record({
      actorUserId: actor.id,
      organizationId: event.organizationId,
      action: 'PAYOUT_HOLD_OVERRIDE_SET',
      entityType: 'Event',
      entityId: eventId,
      metadata: {
        before: { holdDays: event.payoutHoldDays, reason: event.payoutHoldReason },
        after: { holdDays: saved.payoutHoldDays },
        reason: reason.trim(),
        platformHoldDays: platformHold,
        earlyRelease,
      },
    });
    const terms = await this.effectiveFor(event.organizationId);
    return {
      eventId,
      holdDays: saved.payoutHoldDays ?? terms.holdDays,
      source: saved.payoutHoldDays != null ? 'event' : 'terms',
      reason: saved.payoutHoldReason,
      setAt: saved.payoutHoldSetAt,
      platformHoldDays: platformHold,
      earlyRelease,
    };
  }
}

/** Currency codes upper-cased and amounts made whole, so lookups cannot miss on case. */
function normaliseMinimums(raw: Record<string, number> | null): Record<string, number> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, number> = {};
  for (const [currency, amount] of Object.entries(raw)) {
    const value = Number(amount);
    if (!Number.isFinite(value) || value < 0) continue;
    out[currency.toUpperCase()] = Math.round(value);
  }
  return out;
}
