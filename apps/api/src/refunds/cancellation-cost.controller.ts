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
} from '../common/decorators';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { CancellationCostService } from './cancellation-cost.service';

const reason = z.string().trim().min(10).max(500);
const resolveSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('SET_FEE'),
    amountMinor: z.number().int().min(0),
    evidenceRef: z.string().trim().min(3).max(200),
    reason,
  }),
  z.object({ action: z.literal('WAIVE'), reason }),
]);

/**
 * Organizer-cancellation processing costs the provider never stated (`CancellationCostService`).
 * Reading needs FINANCE_READ; settling one by hand needs FINANCE_RESOLVE and a recent second
 * factor, takes a reason, is audited, and works once per cost.
 */
@ApiTags('admin-finance')
@ApiBearerAuth()
@Roles(Role.ADMIN, Role.SUPER_ADMIN)
@RequiresAdmin(AdminPermission.FINANCE_READ)
@Controller('admin/payments/cancellation-costs')
export class CancellationCostAdminController {
  constructor(private readonly costs: CancellationCostService) {}

  @Get('pending')
  @ApiOperation({ summary: 'Cancellation processing costs still waiting for a figure (admin).' })
  pending() {
    return this.costs.listPending();
  }

  @Post(':id/resolve')
  @RequiresAdmin(AdminPermission.FINANCE_RESOLVE)
  @RequiresRecentMfa()
  @ApiOperation({
    summary:
      "Enter the provider dashboard's fee (with its reference) or waive the cost. Once per cost (admin).",
  })
  resolve(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(resolveSchema)) body: z.infer<typeof resolveSchema>,
  ) {
    return this.costs.resolveByHand(id, body, user.id);
  }
}
