import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AdminPermission, Role } from '@eticketsgo/shared-types';
import {
  settlementBlockSchema,
  settlementListSchema,
  settlementReleaseSchema,
  type SettlementBlockInput,
  type SettlementListInput,
  type SettlementReleaseInput,
} from '@eticketsgo/validation';
import { z } from 'zod';
import { SettlementService } from './settlement.service';
import { RazorpayConnectService } from '../razorpay/razorpay-connect.service';

const automaticPayoutsSchema = z.object({
  provider: z.enum(['stripe', 'razorpay']),
  enabled: z.boolean(),
});
type AutomaticPayoutsInput = z.infer<typeof automaticPayoutsSchema>;
const adminLinkSchema = z.object({ linkedAccountId: z.string().trim().min(5).max(64) });
type AdminLinkInput = z.infer<typeof adminLinkSchema>;
import {
  RequiresAdmin,
  RequiresRecentMfa,
  CurrentUser,
  Roles,
  type RequestUser,
} from '../../common/decorators';
import { ZodValidationPipe } from '../../common/zod-validation.pipe';
import { groupScopeFields, type GroupScope } from '../../admin/group-scope';
import { countryFilterField } from '../../admin/country-filter';
import { dayField, refineDateOrder, type ListFilters } from '../../admin/list-filters';

@ApiTags('admin')
@ApiBearerAuth()
@Roles(Role.ADMIN, Role.SUPER_ADMIN)
@RequiresAdmin(AdminPermission.PAYOUT_MANAGE)
@Controller('admin/settlements')
export class SettlementController {
  constructor(
    private readonly settlements: SettlementService,
    private readonly razorpayAccounts: RazorpayConnectService,
  ) {}

  /*
    Extended here rather than in `@eticketsgo/validation` because the grouping parameters and the
    console's filters are an admin-console concern, not part of the settlement contract other
    callers share. Read-only: these narrow which rows are listed and change nothing about them.
  */
  @Get()
  @ApiOperation({ summary: 'List organizer settlements (admin/finance).' })
  list(
    @Query(
      new ZodValidationPipe(
        settlementListSchema
          .extend({
            ...groupScopeFields,
            // Market and a UTC day window; organizer and event are already in the contract.
            country: countryFilterField,
            from: dayField,
            to: dayField,
          })
          .superRefine(refineDateOrder),
      ),
    )
    q: SettlementListInput & GroupScope & Pick<ListFilters, 'country' | 'from' | 'to'>,
  ) {
    return this.settlements.list(q);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Settlement detail + linked payments (admin/finance).' })
  get(@Param('id') id: string) {
    return this.settlements.get(id);
  }

  @RequiresRecentMfa()
  @Post(':id/approve')
  @RequiresAdmin(AdminPermission.PAYOUT_MANAGE, AdminPermission.PAYOUT_EXECUTE)
  @ApiOperation({ summary: 'Approve an eligible settlement for release.' })
  approve(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.settlements.approve(user, id);
  }

  @RequiresRecentMfa()
  @Post(':id/release')
  @RequiresAdmin(AdminPermission.PAYOUT_MANAGE, AdminPermission.PAYOUT_EXECUTE)
  @ApiOperation({ summary: 'Release an approved settlement (idempotent transfer).' })
  release(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(settlementReleaseSchema)) body: SettlementReleaseInput,
  ) {
    return this.settlements.release(user, id, body.note);
  }

  @RequiresRecentMfa()
  @Post(':id/release-hold')
  @RequiresAdmin(AdminPermission.PAYOUT_MANAGE, AdminPermission.PAYOUT_EXECUTE)
  @ApiOperation({
    summary:
      'Lift a hold (Super Admin): the settlement goes back to waiting (automatic ones are then paid by the job).',
  })
  releaseHold(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(settlementReleaseSchema)) body: SettlementReleaseInput,
  ) {
    return this.settlements.releaseHold(user, id, body.note);
  }

  @RequiresRecentMfa()
  @Post(':id/pay-now')
  @RequiresAdmin(AdminPermission.PAYOUT_MANAGE, AdminPermission.PAYOUT_EXECUTE)
  @ApiOperation({
    summary: 'Pay an automatic settlement now (event must be finished; skips the holding period).',
  })
  payNow(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(settlementReleaseSchema)) body: SettlementReleaseInput,
  ) {
    return this.settlements.payNow(user, id, body.note);
  }

  @Get('organizations/:organizationId/automatic-payouts')
  @ApiOperation({ summary: "An organizer's automatic payout state per provider account." })
  automaticFor(@Param('organizationId') organizationId: string) {
    return this.settlements.automaticPayoutsFor(organizationId);
  }

  @RequiresRecentMfa()
  @Post('organizations/:organizationId/automatic-payouts')
  @RequiresAdmin(AdminPermission.PAYOUT_MANAGE, AdminPermission.PAYOUT_EXECUTE)
  @ApiOperation({
    summary:
      "Switch automatic payouts on/off for an organizer's verified provider account (new events only).",
  })
  setAutomatic(
    @CurrentUser() user: RequestUser,
    @Param('organizationId') organizationId: string,
    @Body(new ZodValidationPipe(automaticPayoutsSchema)) body: AutomaticPayoutsInput,
  ) {
    return this.settlements.setAutomaticPayouts(user, organizationId, body.provider, body.enabled);
  }

  /*
    Super Admin override: connect a Razorpay linked account that already exists (made in the
    Razorpay dashboard). Organizers never type an account id; their account is created for them
    from the Payouts page form.
  */
  @RequiresRecentMfa()
  @Post('organizations/:organizationId/razorpay-linked-account')
  @RequiresAdmin(AdminPermission.PAYOUT_MANAGE, AdminPermission.PAYOUT_EXECUTE)
  @ApiOperation({ summary: 'Super Admin: connect an existing Razorpay linked account id.' })
  adminLinkRazorpay(
    @CurrentUser() user: RequestUser,
    @Param('organizationId') organizationId: string,
    @Body(new ZodValidationPipe(adminLinkSchema)) body: AdminLinkInput,
  ) {
    return this.razorpayAccounts.linkAccount(user, organizationId, body.linkedAccountId);
  }

  @Post(':id/block')
  @ApiOperation({ summary: 'Block a settlement (dispute/fraud/review hold).' })
  block(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(settlementBlockSchema)) body: SettlementBlockInput,
  ) {
    return this.settlements.block(user, id, body.reason);
  }
}
