import { Body, Controller, Get, Param, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser, type RequestUser } from '../../common/decorators';
import { ZodValidationPipe } from '../../common/zod-validation.pipe';
import {
  EventOnlineAccessService,
  onlineAccessInputSchema,
  type OnlineAccessInput,
} from './event-online-access.service';

/**
 * The organizer's side of an online event's join link. Owners and managers of the event's own
 * organization only (the service checks membership on the EVENT's organization, never one the
 * client names). Holders read the link through their booking, never here.
 */
@ApiTags('events')
@ApiBearerAuth()
@Controller('events')
export class EventOnlineAccessController {
  constructor(private readonly onlineAccess: EventOnlineAccessService) {}

  @Get(':id/online-access')
  @ApiOperation({ summary: 'Read the join link of an online or hybrid event (organizer).' })
  get(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.onlineAccess.forOrganizer(user, id);
  }

  @Put(':id/online-access')
  @ApiOperation({
    summary: 'Set or remove (joinUrl null) the https join link of an online or hybrid event.',
  })
  set(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(onlineAccessInputSchema)) body: OnlineAccessInput,
  ) {
    return this.onlineAccess.set(user, id, body);
  }
}
