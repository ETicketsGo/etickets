import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { AdminPermission, Role } from '@eticketsgo/shared-types';
import {
  CurrentUser,
  RequiresAdmin,
  RequiresRecentMfa,
  Roles,
  type RequestUser,
} from '../../common/decorators';
import { ZodValidationPipe } from '../../common/zod-validation.pipe';
import { LateCaptureService } from './late-capture.service';

const reasonSchema = z.object({ reason: z.string().trim().min(10).max(500) });
const decideSchema = reasonSchema.extend({ decision: z.enum(['REFUND', 'RESTORE']) });
/** Only for an item filed before payment attempts were recorded; checked against the provider. */
const startSchema = z.object({ bookingId: z.string().min(1).optional() }).default({});

/**
 * Captured payments that no booking applied, in the finance console.
 *
 * Reading is FINANCE_READ. Starting, deciding and re-checking act on a customer's money, so
 * they need FINANCE_RESOLVE; deciding (a refund or issuing tickets) also needs a fresh second
 * factor and a written reason, exactly as approving a ticket refund does. Every action is
 * audited with its actor.
 */
@ApiTags('admin-finance')
@ApiBearerAuth()
@Roles(Role.ADMIN, Role.SUPER_ADMIN)
@RequiresAdmin(AdminPermission.FINANCE_READ)
@Controller('admin/payments/late-captures')
export class LateCaptureController {
  constructor(private readonly lateCaptures: LateCaptureService) {}

  @Get()
  @ApiOperation({ summary: 'Captured payments no booking applied, newest first (admin).' })
  list() {
    return this.lateCaptures.list();
  }

  @Get('by-discrepancy/:discrepancyId')
  @ApiOperation({ summary: 'The late payment behind a finance discrepancy, if any (admin).' })
  forDiscrepancy(@Param('discrepancyId') discrepancyId: string) {
    return this.lateCaptures.forDiscrepancy(discrepancyId);
  }

  @Post('from-discrepancy/:discrepancyId')
  @RequiresAdmin(AdminPermission.FINANCE_RESOLVE)
  @ApiOperation({
    summary:
      'Start recovery for a captured payment filed before recovery existed. Verifies only; sends nothing.',
  })
  start(
    @CurrentUser() user: RequestUser,
    @Param('discrepancyId') discrepancyId: string,
    @Body(new ZodValidationPipe(startSchema)) body: z.infer<typeof startSchema>,
  ) {
    return this.lateCaptures.startForDiscrepancy(discrepancyId, user.id, body?.bookingId);
  }

  @Post(':id/decide')
  @RequiresAdmin(AdminPermission.FINANCE_RESOLVE)
  @RequiresRecentMfa()
  @ApiOperation({ summary: 'Refund in full, or restore the booking when still safe (admin).' })
  decide(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(decideSchema)) body: z.infer<typeof decideSchema>,
  ) {
    return this.lateCaptures.decide(id, body.decision, user.id, body.reason);
  }

  @Post(':id/recheck')
  @RequiresAdmin(AdminPermission.FINANCE_RESOLVE)
  @ApiOperation({ summary: 'Ask the provider again now, e.g. after a dashboard refund (admin).' })
  recheck(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.lateCaptures.recheck(id, user.id);
  }
}
