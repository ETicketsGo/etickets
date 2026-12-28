import { Body, Controller, Get, Param, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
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
import { requestClientIp } from '../../common/client-ip';
import { PlatformEarningsSweepService } from './platform-earnings-sweep.service';
import { StripeWebhookReviewService } from '../webhooks/stripe/stripe-webhook-review.service';

const reasonBody = z.object({ reason: z.string().trim().min(3).max(500) });

/**
 * Money position for the admin finance page: per currency, what of the platform's Stripe balance
 * belongs to organizers and buyers, the reserve, and what is the company's own (the amount the
 * earnings sweep may pay out). Plus the recent earnings payouts. READ ONLY (FINANCE_READ).
 */
@ApiTags('admin-finance')
@ApiBearerAuth()
@Roles(Role.ADMIN, Role.SUPER_ADMIN)
@RequiresAdmin(AdminPermission.FINANCE_READ)
@Controller('admin/payments/finance')
export class MoneyPositionController {
  constructor(
    private readonly sweep: PlatformEarningsSweepService,
    private readonly review: StripeWebhookReviewService,
  ) {}

  @Get('position')
  @ApiOperation({ summary: 'Stripe money position and earnings sweep payouts (admin, read only).' })
  async position() {
    const { balanceRead, positions } = await this.sweep.companyPosition();
    return {
      asOf: new Date().toISOString(),
      sweepEnabled: this.sweep.enabled,
      terms: this.sweep.terms(),
      balanceRead,
      positions,
      recentPayouts: await this.sweep.recent(10),
      blockingWebhooks: await this.sweep.blockingWebhooks(),
    };
  }

  /*
    The two ways to clear a Stripe webhook event that holds the earnings sweep. Super Admin on top
    with FINANCE_RESOLVE (closing a finance finding), a fresh second factor, and a reason; both audited.
  */
  @Post('webhooks/:id/retry')
  @Roles(Role.SUPER_ADMIN)
  @RequiresAdmin(AdminPermission.FINANCE_RESOLVE)
  @RequiresRecentMfa()
  @ApiOperation({ summary: 'Run a stuck Stripe webhook event again (Super Admin).' })
  retryWebhook(
    @CurrentUser() actor: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(reasonBody)) body: z.infer<typeof reasonBody>,
    @Req() req: Request,
  ) {
    return this.review.retry(actor, id, body.reason, { ip: requestClientIp(req) });
  }

  @Post('webhooks/:id/mark-reviewed')
  @Roles(Role.SUPER_ADMIN)
  @RequiresAdmin(AdminPermission.FINANCE_RESOLVE)
  @RequiresRecentMfa()
  @ApiOperation({ summary: 'Close a stuck Stripe webhook event after review (Super Admin).' })
  markWebhookReviewed(
    @CurrentUser() actor: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(reasonBody)) body: z.infer<typeof reasonBody>,
    @Req() req: Request,
  ) {
    return this.review.markReviewed(actor, id, body.reason, { ip: requestClientIp(req) });
  }
}
