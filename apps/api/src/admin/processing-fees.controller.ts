import { Body, Controller, Get, Param, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { AdminPermission, Role } from '@eticketsgo/shared-types';
import { CurrentUser, RequiresAdmin, RequiresRecentMfa, Roles } from '../common/decorators';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import {
  MAX_PROCESSING_FIXED_MINOR,
  MAX_PROCESSING_PERCENT_BPS,
  MAX_PROVIDER_TAX_BPS,
  ProcessingFeesService,
} from './processing-fees.service';

const percentBps = z.number().int().min(0).max(MAX_PROCESSING_PERCENT_BPS);
const fixedMinor = z.number().int().min(0).max(MAX_PROCESSING_FIXED_MINOR);
const mode = z.enum(['FLAT', 'COST_RECOVERY']);
const provider = z.object({
  percentBps,
  fixedMinor,
  taxOnFeeBps: z.number().int().min(0).max(MAX_PROVIDER_TAX_BPS),
});
const updateSchema = z.object({
  percentBps,
  fixedMinor,
  mode: mode.optional(),
  provider: provider.optional(),
  reason: z.string().trim().min(10).max(1000),
  expected: z.object({
    percentBps,
    fixedMinor,
    mode: mode.optional(),
    provider: provider.optional(),
  }),
});
type UpdateBody = z.infer<typeof updateSchema>;

/**
 * The payment processing fee buyers pay, per market: FLAT (a percentage plus an optional fixed
 * amount per booking) or COST_RECOVERY (the provider's own cost, at the provider rates stored here).
 *
 * Reading needs PLATFORM_CONFIG_READ, like the fee schedules. Changing it changes what every
 * later buyer pays at once, so it needs what publishing a fee schedule alone needs (the
 * emergency rollback): PLATFORM_CONFIG and FEE_SCHEDULE_APPROVE, a fresh second-factor check,
 * and a reason. Every change is kept in the processing fee history and the audit log.
 *
 * The class default is the write, so a handler that forgot its decorator fails closed.
 */
@ApiTags('admin')
@ApiBearerAuth()
@Roles(Role.ADMIN, Role.SUPER_ADMIN)
@RequiresAdmin(AdminPermission.PLATFORM_CONFIG, AdminPermission.FEE_SCHEDULE_APPROVE)
@Controller('admin/processing-fees')
export class ProcessingFeesController {
  constructor(private readonly fees: ProcessingFeesService) {}

  @Get()
  @RequiresAdmin(AdminPermission.PLATFORM_CONFIG_READ)
  @ApiOperation({ summary: 'The processing fee per market, the provider rate and the history.' })
  list() {
    return this.fees.list();
  }

  @Put(':currency')
  @RequiresAdmin(AdminPermission.PLATFORM_CONFIG, AdminPermission.FEE_SCHEDULE_APPROVE)
  @RequiresRecentMfa()
  @ApiOperation({ summary: 'Set a market processing fee (new bookings only), with a reason.' })
  update(
    @CurrentUser() user: { id: string },
    @Param('currency') currency: string,
    @Body(new ZodValidationPipe(updateSchema)) body: UpdateBody,
  ) {
    return this.fees.update(user.id, currency, {
      percentBps: body.percentBps,
      fixedMinor: body.fixedMinor,
      ...(body.mode ? { mode: body.mode } : {}),
      ...(body.provider ? { provider: body.provider } : {}),
      reason: body.reason,
      expected: {
        percentBps: body.expected.percentBps,
        fixedMinor: body.expected.fixedMinor,
        ...(body.expected.mode ? { mode: body.expected.mode } : {}),
        ...(body.expected.provider ? { provider: body.expected.provider } : {}),
      },
    });
  }
}
