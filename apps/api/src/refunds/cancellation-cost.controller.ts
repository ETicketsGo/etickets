import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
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
const enterFeeSchema = z
  .object({
    amountMinor: z.number().int().min(0),
    evidenceRef: z.string().trim().min(3).max(200),
    reason,
  })
  .strict();
const decideSchema = z.object({ costBearer: z.enum(['ORGANIZER', 'PLATFORM']), reason }).strict();
const waiveSchema = z.object({ reason }).strict();
const listSchema = z.object({
  status: z.enum(['PENDING', 'UNDECIDED', 'CHARGED', 'ABSORBED']).optional(),
  currency: z
    .string()
    .trim()
    .regex(/^[A-Za-z]{3}$/)
    .optional(),
  organizationId: z.string().trim().min(1).max(64).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(100).optional(),
});

/**
 * Cancellation processing costs (`CancellationCostService`): the admin Cancellation costs page.
 * Reading needs FINANCE_READ. Deciding who bears an UNDECIDED cost, entering the provider's fee and
 * waiving each need FINANCE_RESOLVE and a recent second factor, take a reason, are audited, work
 * once per cost and refuse a member of the cost's organization.
 */
@ApiTags('admin-finance')
@ApiBearerAuth()
@Roles(Role.ADMIN, Role.SUPER_ADMIN)
@RequiresAdmin(AdminPermission.FINANCE_READ)
@Controller('admin/payments/cancellation-costs')
export class CancellationCostAdminController {
  constructor(private readonly costs: CancellationCostService) {}

  @Get()
  @ApiOperation({
    summary: 'Cancellation processing costs by status, currency, organizer (admin).',
  })
  list(@Query(new ZodValidationPipe(listSchema)) q: z.infer<typeof listSchema>) {
    return this.costs.list(q);
  }

  @Get('pending')
  @ApiOperation({ summary: 'Cancellation processing costs still waiting for a figure (admin).' })
  pending() {
    return this.costs.listPending();
  }

  @Post(':id/fee')
  @RequiresAdmin(AdminPermission.FINANCE_RESOLVE)
  @RequiresRecentMfa()
  @ApiOperation({
    summary: "Enter the provider dashboard's fee with its reference. Once per cost (admin).",
  })
  enterFee(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(enterFeeSchema)) body: z.infer<typeof enterFeeSchema>,
  ) {
    return this.costs.enterFeeByHand(id, body, user.id);
  }

  @Post(':id/decide')
  @RequiresAdmin(AdminPermission.FINANCE_RESOLVE)
  @RequiresRecentMfa()
  @ApiOperation({ summary: 'Decide who bears an UNDECIDED cost. Once per cost (admin).' })
  decide(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(decideSchema)) body: z.infer<typeof decideSchema>,
  ) {
    return this.costs.decideByHand(id, body, user.id);
  }

  @Post(':id/waive')
  @RequiresAdmin(AdminPermission.FINANCE_RESOLVE)
  @RequiresRecentMfa()
  @ApiOperation({ summary: 'Waive a cost: ETicketsGo absorbs it. Once per cost (admin).' })
  waive(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(waiveSchema)) body: z.infer<typeof waiveSchema>,
  ) {
    return this.costs.waiveByHand(id, body, user.id);
  }
}
