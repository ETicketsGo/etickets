import { Controller, Get } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AdminPermission, Role } from '@eticketsgo/shared-types';
import { RequiresAdmin, Roles } from '../../common/decorators';
import { PlatformEarningsSweepService } from './platform-earnings-sweep.service';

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
  constructor(private readonly sweep: PlatformEarningsSweepService) {}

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
    };
  }
}
