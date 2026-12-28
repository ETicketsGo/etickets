import { Module } from '@nestjs/common';
import { PaymentsModule } from '../payments.module';
import { ProcessingFeePreviewService } from './processing-fee-preview.service';
import { ProcessingFeeRecorderService } from './processing-fee-recorder.service';

/**
 * The provider's actual processing fee: recorded after a payment succeeds (the worker's sweep)
 * and read for the cancellation preview. Its own module so the event and show modules can reach
 * the preview without importing the whole payments module themselves.
 */
@Module({
  imports: [PaymentsModule],
  providers: [ProcessingFeePreviewService, ProcessingFeeRecorderService],
  exports: [ProcessingFeePreviewService, ProcessingFeeRecorderService],
})
export class ProcessingFeeModule {}
