import { Module } from '@nestjs/common';
import { AdminReportsController, ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';
import { OrganizerSalesSummaryService } from './organizer-sales-summary.service';

@Module({
  controllers: [ReportsController, AdminReportsController],
  providers: [ReportsService, OrganizerSalesSummaryService],
  exports: [ReportsService, OrganizerSalesSummaryService],
})
export class ReportsModule {}
