import { Module } from '@nestjs/common';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';
import { AccountDeletionService } from './account-deletion.service';
import { DevicesController } from './devices.controller';
import { PersonalDataExportService } from './personal-data-export.service';
import { DevicesService } from './devices.service';
import { SavedEventsController } from './saved-events.controller';
import { SavedEventsService } from './saved-events.service';

@Module({
  controllers: [UsersController, DevicesController, SavedEventsController],
  providers: [
    UsersService,
    AccountDeletionService,
    DevicesService,
    PersonalDataExportService,
    SavedEventsService,
  ],
  exports: [UsersService, AccountDeletionService, DevicesService],
})
export class UsersModule {}
