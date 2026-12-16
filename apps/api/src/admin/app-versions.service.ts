import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService, type AuditEntry } from '../audit/audit.service';
import { AppException, ErrorCodes } from '../common/errors';
import {
  APP_PLATFORMS,
  appVersionProblem,
  nextConfirmedLatest,
  type AppPlatform,
  type AppVersionInput,
} from './app-versions';

export interface PublicAppConfig {
  platform: AppPlatform;
  minimumSupportedVersion: string | null;
  latestVersion: string | null;
  storeUrl: string | null;
  mandatoryEnabled: boolean;
  message: string | null;
}

export interface AdminAppVersion {
  platform: AppPlatform;
  configured: boolean;
  latestVersion: string;
  minimumSupportedVersion: string;
  confirmedLatestVersion: string | null;
  storeUrl: string;
  mandatoryEnabled: boolean;
  message: string | null;
  updatedAt: string | null;
}

const EMPTY: Omit<PublicAppConfig, 'platform'> = {
  minimumSupportedVersion: null,
  latestVersion: null,
  storeUrl: null,
  mandatoryEnabled: false,
  message: null,
};

@Injectable()
export class AppVersionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** What the app reads. Nothing configured: all null and no kill switch, so no prompt. */
  async publicConfig(platform: AppPlatform): Promise<PublicAppConfig> {
    const row = await this.prisma.appVersionConfig.findUnique({ where: { platform } });
    if (!row) return { platform, ...EMPTY };
    return {
      platform,
      minimumSupportedVersion: row.minimumSupportedVersion,
      // Only a version confirmed live in the store is offered: an "update available" prompt for
      // a version nobody can download yet sends people to a store page with nothing new.
      latestVersion: row.confirmedLatestVersion,
      storeUrl: row.storeUrl,
      mandatoryEnabled: row.mandatoryEnabled,
      message: row.message,
    };
  }

  async list(): Promise<{ platforms: AdminAppVersion[] }> {
    const rows = await this.prisma.appVersionConfig.findMany();
    return {
      platforms: APP_PLATFORMS.map((platform) => {
        const r = rows.find((x) => x.platform === platform);
        return {
          platform,
          configured: !!r,
          latestVersion: r?.latestVersion ?? '',
          minimumSupportedVersion: r?.minimumSupportedVersion ?? '',
          confirmedLatestVersion: r?.confirmedLatestVersion ?? null,
          storeUrl: r?.storeUrl ?? '',
          mandatoryEnabled: r?.mandatoryEnabled ?? false,
          message: r?.message ?? null,
          updatedAt: r ? r.updatedAt.toISOString() : null,
        };
      }),
    };
  }

  async update(actorUserId: string, platform: AppPlatform, input: AppVersionInput) {
    let entry: AuditEntry | undefined;
    await this.prisma.$transaction(async (tx) => {
      const before = await tx.appVersionConfig.findUnique({ where: { platform } });
      const confirmed = before?.confirmedLatestVersion ?? null;
      const problem = appVersionProblem(input, confirmed);
      if (problem) {
        throw new AppException(ErrorCodes.VALIDATION_FAILED, problem.message, 400, {
          reason: problem.code,
        });
      }
      const values = {
        latestVersion: input.latestVersion.trim(),
        minimumSupportedVersion: input.minimumSupportedVersion.trim(),
        confirmedLatestVersion: nextConfirmedLatest(input, confirmed),
        storeUrl: input.storeUrl.trim(),
        mandatoryEnabled: input.mandatoryEnabled,
        message: input.message?.trim() ? input.message.trim() : null,
        updatedByUserId: actorUserId,
      };
      await tx.appVersionConfig.upsert({
        where: { platform },
        create: { platform, ...values },
        update: values,
      });
      entry = {
        actorUserId,
        action: 'APP_VERSION_CONFIG_UPDATED',
        entityType: 'AppVersionConfig',
        entityId: platform,
        metadata: {
          platform,
          before: before
            ? {
                latestVersion: before.latestVersion,
                minimumSupportedVersion: before.minimumSupportedVersion,
                mandatoryEnabled: before.mandatoryEnabled,
                storeUrl: before.storeUrl,
                message: before.message,
                confirmedLatestVersion: before.confirmedLatestVersion,
              }
            : null,
          after: {
            latestVersion: values.latestVersion,
            minimumSupportedVersion: values.minimumSupportedVersion,
            mandatoryEnabled: values.mandatoryEnabled,
            storeUrl: values.storeUrl,
            message: values.message,
            confirmedLatestVersion: values.confirmedLatestVersion,
          },
          confirmedLive: input.liveInStore,
        },
      };
      await this.audit.recordInTransaction(tx, entry);
    });
    if (entry) this.audit.afterCommit(entry);
    return (await this.list()).platforms.find((p) => p.platform === platform)!;
  }

  /**
   * Back to "not configured": the app is offered nothing and forced to nothing, exactly as
   * before any settings existed. The way out of a wrong setting without touching the database.
   */
  async reset(actorUserId: string, platform: AppPlatform) {
    let entry: AuditEntry | undefined;
    await this.prisma.$transaction(async (tx) => {
      const before = await tx.appVersionConfig.findUnique({ where: { platform } });
      if (!before) return;
      await tx.appVersionConfig.deleteMany({ where: { platform } });
      entry = {
        actorUserId,
        action: 'APP_VERSION_CONFIG_RESET',
        entityType: 'AppVersionConfig',
        entityId: platform,
        metadata: {
          platform,
          before: {
            latestVersion: before.latestVersion,
            minimumSupportedVersion: before.minimumSupportedVersion,
            confirmedLatestVersion: before.confirmedLatestVersion,
            mandatoryEnabled: before.mandatoryEnabled,
            storeUrl: before.storeUrl,
            message: before.message,
          },
          after: null,
        },
      };
      await this.audit.recordInTransaction(tx, entry);
    });
    if (entry) this.audit.afterCommit(entry);
    return (await this.list()).platforms.find((p) => p.platform === platform)!;
  }
}
