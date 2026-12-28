import { Body, Controller, Delete, Get, Header, Param, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { AdminPermission, Role } from '@eticketsgo/shared-types';
import { CurrentUser, Public, RequiresAdmin, RequiresRecentMfa, Roles } from '../common/decorators';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { AppVersionsService } from './app-versions.service';
import { APP_PLATFORMS, type AppPlatform } from './app-versions';

const platformSchema = z.enum(APP_PLATFORMS);

/** The app reads this at launch. Public, same for every market, safe to cache for a minute. */
@ApiTags('public')
@Controller('public/app-config')
export class PublicAppConfigController {
  constructor(private readonly versions: AppVersionsService) {}

  @Public()
  @Get()
  @Header('Cache-Control', 'public, max-age=60')
  @ApiOperation({ summary: 'Minimum and latest mobile app version for a platform.' })
  get(
    @Query(new ZodValidationPipe(z.object({ platform: platformSchema })))
    q: {
      platform: AppPlatform;
    },
  ) {
    return this.versions.publicConfig(q.platform);
  }
}

const updateSchema = z.object({
  latestVersion: z.string().trim().max(20),
  minimumSupportedVersion: z.string().trim().max(20),
  storeUrl: z.string().trim().max(500),
  mandatoryEnabled: z.boolean(),
  message: z.string().trim().max(300).nullable().optional(),
  liveInStore: z.boolean(),
});
type UpdateBody = z.infer<typeof updateSchema>;

/** The mobile app versions, edited by a Super Admin. The class default is the write (fails closed). */
@ApiTags('admin')
@ApiBearerAuth()
@Roles(Role.SUPER_ADMIN)
@RequiresAdmin(AdminPermission.PLATFORM_CONFIG)
@Controller('admin/app-versions')
export class AppVersionsController {
  constructor(private readonly versions: AppVersionsService) {}

  @Get()
  @RequiresAdmin(AdminPermission.PLATFORM_CONFIG_READ)
  @ApiOperation({ summary: 'The mobile app version settings for Android and iOS.' })
  list() {
    return this.versions.list();
  }

  @Put(':platform')
  @RequiresRecentMfa()
  @ApiOperation({ summary: 'Set the app versions for a platform.' })
  update(
    @CurrentUser() user: { id: string },
    @Param('platform', new ZodValidationPipe(platformSchema)) platform: AppPlatform,
    @Body(new ZodValidationPipe(updateSchema)) body: UpdateBody,
  ) {
    return this.versions.update(user.id, platform, body);
  }

  @Delete(':platform')
  @RequiresRecentMfa()
  @ApiOperation({ summary: 'Reset a platform to "not configured" (no update prompts).' })
  reset(
    @CurrentUser() user: { id: string },
    @Param('platform', new ZodValidationPipe(platformSchema)) platform: AppPlatform,
  ) {
    return this.versions.reset(user.id, platform);
  }
}
