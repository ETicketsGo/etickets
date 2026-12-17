import { Controller, Get, Param } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Role } from '@eticketsgo/shared-types';
import { CurrentUser, Roles, type RequestUser } from '../../common/decorators';
import { OrganizerOnly } from '../../tenancy/organizer-only.guard';
import { OrganizerPayoutsService } from './organizer-payouts.service';

/** Read-only: the organizer's payout setup and automatic payout status per event. */
@ApiTags('organizer-payments')
@ApiBearerAuth()
@Roles(Role.ORGANIZER_OWNER, Role.ORGANIZER_MANAGER)
@OrganizerOnly('payments.automatic-payouts')
@Controller('organizers/:organizerId/payments')
export class OrganizerPayoutsController {
  constructor(private readonly payouts: OrganizerPayoutsService) {}

  @Get('payout-setup')
  @ApiOperation({
    summary:
      'Payout setup per provider (NOT_STARTED / IN_PROGRESS / ACTION_REQUIRED / VERIFIED) and where to start it.',
  })
  setup(@CurrentUser() user: RequestUser, @Param('organizerId') organizerId: string) {
    return this.payouts.setup(user, organizerId);
  }

  @Get('automatic-payouts')
  @ApiOperation({ summary: 'Automatic payout status of each event (held, paying, paid...).' })
  settlements(@CurrentUser() user: RequestUser, @Param('organizerId') organizerId: string) {
    return this.payouts.settlements(user, organizerId);
  }
}
