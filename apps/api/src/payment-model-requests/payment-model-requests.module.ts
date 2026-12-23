import { Module } from '@nestjs/common';
import {
  AdminPaymentModelController,
  OrganizerPaymentModelController,
} from './payment-model-requests.controller';
import { PaymentModelRequestsService } from './payment-model-requests.service';

/** Organizer payment model requests: a decision record, read by no money code. */
@Module({
  controllers: [OrganizerPaymentModelController, AdminPaymentModelController],
  providers: [PaymentModelRequestsService],
})
export class PaymentModelRequestsModule {}
