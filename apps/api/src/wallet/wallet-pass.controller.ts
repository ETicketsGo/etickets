import { Controller, Get, Header, Param, StreamableFile } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { WalletPassService } from './wallet-pass.service';
import { CurrentUser, Public, type RequestUser } from '../common/decorators';

const PKPASS = 'application/vnd.apple.pkpass';
// Pass generation signs on every call; keep it bounded per user/IP.
const PASS_THROTTLE = { default: { limit: 30, ttl: 60_000 } };

/**
 * Wallet-pass endpoints. `providers` is public and non-secret (clients show an "Add to
 * wallet" button only for a `configured` provider). The pass routes authorize exactly like
 * viewing the ticket: the signed-in holder, or a guest holding their emailed access link.
 */
@ApiTags('wallet')
@ApiBearerAuth()
@Controller('wallet')
export class WalletPassController {
  constructor(private readonly wallet: WalletPassService) {}

  @Public()
  @Get('providers')
  @ApiOperation({ summary: 'Wallet provider availability (non-secret status only).' })
  providers() {
    return this.wallet.providersStatus();
  }

  @Get('tickets/:ticketId/apple')
  @Throttle(PASS_THROTTLE)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Signed Apple Wallet .pkpass for a ticket the user may view.' })
  async apple(@CurrentUser() user: RequestUser, @Param('ticketId') ticketId: string) {
    const file = await this.wallet.applePassForUser(user, ticketId);
    return new StreamableFile(file, {
      type: PKPASS,
      disposition: 'attachment; filename="ticket.pkpass"',
    });
  }

  @Get('tickets/:ticketId/google')
  @Throttle(PASS_THROTTLE)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Signed Save-to-Google-Wallet link for a ticket the user may view.' })
  google(@CurrentUser() user: RequestUser, @Param('ticketId') ticketId: string) {
    return this.wallet.googleLinkForUser(user, ticketId);
  }

  @Public()
  @Get('guest/:token/tickets/:ticketId/apple')
  @Throttle(PASS_THROTTLE)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Apple Wallet .pkpass for a guest booking (emailed access link).' })
  async guestApple(@Param('token') token: string, @Param('ticketId') ticketId: string) {
    const file = await this.wallet.applePassForGuest(token, ticketId);
    return new StreamableFile(file, {
      type: PKPASS,
      disposition: 'attachment; filename="ticket.pkpass"',
    });
  }

  @Public()
  @Get('guest/:token/tickets/:ticketId/google')
  @Throttle(PASS_THROTTLE)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Google Wallet save link for a guest booking (emailed access link).' })
  guestGoogle(@Param('token') token: string, @Param('ticketId') ticketId: string) {
    return this.wallet.googleLinkForGuest(token, ticketId);
  }
}
