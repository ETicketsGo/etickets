import { Module } from '@nestjs/common';
import { TicketsModule } from '../tickets/tickets.module';
import { BookingOrchestrationModule } from '../bookings/orchestration/booking-orchestration.module';
import { WalletPassController } from './wallet-pass.controller';
import { WalletPassService } from './wallet-pass.service';
import { WalletConfigService } from './wallet-config.service';
import { AppleWalletAdapter } from './provider/apple-wallet.adapter';
import { GoogleWalletAdapter } from './provider/google-wallet.adapter';

/**
 * Wallet passes (ADR-035). Projects existing valid tickets into signed Apple (.pkpass) and
 * Google (save link) passes via environment-based adapters. Reuses the ticket source of
 * truth + QR signing + authorization (TicketsModule). Global Config/Audit are provided
 * app-wide. No secret material is embedded — providers fail closed when unconfigured.
 */
@Module({
  imports: [TicketsModule, BookingOrchestrationModule],
  controllers: [WalletPassController],
  providers: [WalletPassService, WalletConfigService, AppleWalletAdapter, GoogleWalletAdapter],
})
export class WalletModule {}
