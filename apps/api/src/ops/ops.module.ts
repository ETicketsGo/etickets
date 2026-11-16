import { Module } from '@nestjs/common';
import { OpsController } from './ops.controller';
import { OpsService } from './ops.service';
import { MaintenanceService } from './maintenance.service';
import { holdsQueueProvider } from './holds-queue.provider';
import { BackupAlertService } from './backup-alert.service';

/**
 * Internal operations console. Additive and admin-gated. PrismaModule/RedisModule
 * are @Global so they need no explicit import here. Exports MaintenanceService so
 * the global MaintenanceGuard (registered in AppModule) can resolve it.
 */
@Module({
  controllers: [OpsController],
  providers: [OpsService, MaintenanceService, holdsQueueProvider, BackupAlertService],
  // BackupAlertService is run by the worker's backup-alert-check job (apps/worker/src/main.ts).
  exports: [OpsService, MaintenanceService, BackupAlertService],
})
export class OpsModule {}
