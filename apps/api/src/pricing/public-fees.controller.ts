import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { Public } from '../common/decorators';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { PublicFeesService } from './public-fees.service';

/** Generous for a person, small enough that the estimate cannot be used to stress the API. */
const estimateSchema = z.object({
  country: z.string().trim().min(2).max(40),
  lines: z
    .array(
      z.object({
        unitPriceMinor: z.number().int().min(0).max(100_000_000),
        quantity: z.number().int().min(1).max(100),
      }),
    )
    .min(1)
    .max(10),
  discountMinor: z.number().int().min(0).max(1_000_000_000).optional(),
});

@ApiTags('public')
@Controller('public/fees')
export class PublicFeesController {
  constructor(private readonly fees: PublicFeesService) {}

  @Public()
  @Get()
  @ApiOperation({
    summary: 'The published platform fee schedule for every market with a public fee page.',
  })
  schedules() {
    return this.fees.schedules();
  }

  @Public()
  @Post('estimate')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Estimate platform and payment processing fees from the published schedule (no event, no tax).',
  })
  estimate(@Body(new ZodValidationPipe(estimateSchema)) body: z.infer<typeof estimateSchema>) {
    return this.fees.estimate(body);
  }
}
