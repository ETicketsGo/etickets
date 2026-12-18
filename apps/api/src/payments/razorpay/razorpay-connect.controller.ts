import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Role } from '@eticketsgo/shared-types';
import {
  razorpayLinkedAccountFormSchema,
  type RazorpayLinkedAccountFormInput,
} from '@eticketsgo/validation';
import { RazorpayConnectService } from './razorpay-connect.service';
import { RazorpayLinkedAccountService } from './razorpay-linked-account.service';
import { CurrentUser, Roles, type RequestUser } from '../../common/decorators';
import { ZodValidationPipe } from '../../common/zod-validation.pipe';
import { OrganizerOnly } from '../../tenancy/organizer-only.guard';

/**
 * Organizer self-service Razorpay Route (India) payout account. ETicketsGo creates the linked
 * account through Razorpay's API from the organizer's saved details plus one short form.
 */
@ApiTags('organizer-payments')
@ApiBearerAuth()
@Roles(Role.ORGANIZER_OWNER, Role.ORGANIZER_MANAGER)
// Which account an organizer is paid into. Staff use the merchant onboarding pages on /admin.
@OrganizerOnly('payments.razorpay-route')
@Controller('organizers/:organizerId/payments/razorpay')
export class RazorpayConnectController {
  constructor(
    private readonly connect: RazorpayConnectService,
    private readonly linkedAccounts: RazorpayLinkedAccountService,
  ) {}

  /*
    There is no organizer route that takes a Razorpay account id any more (2026-12): the account
    is created for the organizer from their saved details plus the form below. A Super Admin can
    still connect an existing id (POST /admin/settlements/organizations/:id/razorpay-linked-account).
  */
  @Get('linked-account')
  @ApiOperation({ summary: 'Automatic payout account (Razorpay Route): status, next step, form.' })
  linkedAccount(@CurrentUser() user: RequestUser, @Param('organizerId') organizerId: string) {
    return this.linkedAccounts.view(user, organizerId);
  }

  @Post('linked-account')
  @ApiOperation({
    summary: 'Create (or correct) the Razorpay Route account from saved details plus this form.',
  })
  submitLinkedAccount(
    @CurrentUser() user: RequestUser,
    @Param('organizerId') organizerId: string,
    @Body(new ZodValidationPipe(razorpayLinkedAccountFormSchema))
    body: RazorpayLinkedAccountFormInput,
  ) {
    return this.linkedAccounts.submit(user, organizerId, body);
  }

  @Get('status')
  @ApiOperation({ summary: 'Razorpay payout account status (route/KYC readiness).' })
  status(@CurrentUser() user: RequestUser, @Param('organizerId') organizerId: string) {
    return this.connect.getStatus(user, organizerId);
  }
}
