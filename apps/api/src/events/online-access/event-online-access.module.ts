import { Module } from '@nestjs/common';
import { EventOnlineAccessController } from './event-online-access.controller';
import { EventOnlineAccessService } from './event-online-access.service';

/** EVT-07. Depends only on the global Prisma, tenancy and audit modules, so anything may import it. */
@Module({
  controllers: [EventOnlineAccessController],
  providers: [EventOnlineAccessService],
  exports: [EventOnlineAccessService],
})
export class EventOnlineAccessModule {}
