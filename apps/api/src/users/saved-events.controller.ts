import { Controller, Delete, Get, HttpCode, HttpStatus, Param, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { CurrentUser, type RequestUser } from '../common/decorators';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { SavedEventsService } from './saved-events.service';

const eventIdParam = new ZodValidationPipe(z.string().trim().min(1).max(64));

/** The signed-in person's own saved events. No route takes a user id. */
@ApiTags('users')
@ApiBearerAuth()
@Controller('users/me/saved-events')
export class SavedEventsController {
  constructor(private readonly saved: SavedEventsService) {}

  @Get()
  @ApiOperation({
    summary: 'Events I saved, newest first (ids; details come from /public/events).',
  })
  list(@CurrentUser() user: RequestUser) {
    return this.saved.list(user);
  }

  @Put(':eventId')
  @ApiOperation({ summary: 'Save an event. Idempotent. At most 200 per person.' })
  save(@CurrentUser() user: RequestUser, @Param('eventId', eventIdParam) eventId: string) {
    return this.saved.save(user, eventId);
  }

  @Delete(':eventId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Remove a saved event. Idempotent.' })
  async remove(@CurrentUser() user: RequestUser, @Param('eventId', eventIdParam) eventId: string) {
    await this.saved.remove(user, eventId);
  }
}
