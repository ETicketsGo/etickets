import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AdminPermission, Role } from '@eticketsgo/shared-types';
import { z } from 'zod';
import {
  CurrentUser,
  RequiresAdmin,
  RequiresRecentMfa,
  Roles,
  type RequestUser,
} from '../common/decorators';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { OrganizerOnly } from '../tenancy/organizer-only.guard';
import { PaymentModelRequestsService } from './payment-model-requests.service';

const requestSchema = z.object({
  kind: z.enum(['EARLIER_PAYOUTS', 'DIRECT_COLLECTION']),
  reason: z.string().trim().min(10, 'Tell us why, in at least 10 characters.').max(500),
});
type RequestInput = z.infer<typeof requestSchema>;

const decisionSchema = z.object({
  reason: z.string().trim().min(10, 'Say why, in at least 10 characters.').max(500),
});
type DecisionInput = z.infer<typeof decisionSchema>;

const listSchema = z.object({
  status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'WITHDRAWN']).optional(),
});
type ListInput = z.infer<typeof listSchema>;

/** "How you get paid" on the organizer Payouts page. Records requests; moves no money. */
@ApiTags('organizer-payments')
@ApiBearerAuth()
@Roles(Role.ORGANIZER_OWNER, Role.ORGANIZER_MANAGER)
@OrganizerOnly('payments.payment-model')
@Controller('organizers/:organizerId/payment-model')
export class OrganizerPaymentModelController {
  constructor(private readonly requests: PaymentModelRequestsService) {}

  @Get()
  @ApiOperation({ summary: 'Current payment model, eligibility and requests.' })
  view(@CurrentUser() user: RequestUser, @Param('organizerId') organizerId: string) {
    return this.requests.organizerView(user, organizerId);
  }

  @Post('requests')
  @ApiOperation({ summary: 'Ask for earlier payouts or direct collection (a request only).' })
  request(
    @CurrentUser() user: RequestUser,
    @Param('organizerId') organizerId: string,
    @Body(new ZodValidationPipe(requestSchema)) body: RequestInput,
  ) {
    return this.requests.request(user, organizerId, body);
  }

  @Post('requests/:id/withdraw')
  @ApiOperation({ summary: 'Withdraw an open or approved (not switched on) request.' })
  withdraw(
    @CurrentUser() user: RequestUser,
    @Param('organizerId') organizerId: string,
    @Param('id') id: string,
  ) {
    return this.requests.withdraw(user, organizerId, id);
  }
}

/** Super Admin queue. A decision is recorded and audited; nothing is switched on. */
@ApiTags('admin')
@ApiBearerAuth()
@Roles(Role.ADMIN, Role.SUPER_ADMIN)
@RequiresAdmin(AdminPermission.PAYOUT_MANAGE)
@Controller('admin/payment-model-requests')
export class AdminPaymentModelController {
  constructor(private readonly requests: PaymentModelRequestsService) {}

  @Get()
  @ApiOperation({ summary: 'Organizer payment model requests.' })
  list(@Query(new ZodValidationPipe(listSchema)) q: ListInput) {
    return this.requests.adminList(q.status);
  }

  @RequiresRecentMfa()
  @Post(':id/approve')
  @RequiresAdmin(AdminPermission.PAYOUT_MANAGE, AdminPermission.PAYOUT_EXECUTE)
  @ApiOperation({ summary: 'Super Admin: approve (records the decision only).' })
  approve(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(decisionSchema)) body: DecisionInput,
  ) {
    return this.requests.decide(user, id, 'APPROVED', body.reason);
  }

  @RequiresRecentMfa()
  @Post(':id/reject')
  @RequiresAdmin(AdminPermission.PAYOUT_MANAGE, AdminPermission.PAYOUT_EXECUTE)
  @ApiOperation({ summary: 'Super Admin: reject, with a reason.' })
  reject(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(decisionSchema)) body: DecisionInput,
  ) {
    return this.requests.decide(user, id, 'REJECTED', body.reason);
  }
}
