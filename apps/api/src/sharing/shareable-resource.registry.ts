import { Injectable } from '@nestjs/common';
import { ResourceType } from '@eticketsgo/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { QrService } from '../tickets/qr.service';
import { ACCEPTED_TRANSFERS } from '../tickets/ticket-holder';
import type { ShareableResource } from './shareable-resource';
import { TicketShareableResource } from './resources/ticket-shareable.resource';

/**
 * Resolves a (resourceType, id) to a {@link ShareableResource}. Today only TICKET
 * is registered; new wallet items (memberships, passes, vouchers) register a
 * resolver here without touching the sharing engine. See ADR-032.
 */
@Injectable()
export class ShareableResourceRegistry {
  constructor(
    private readonly prisma: PrismaService,
    private readonly qr: QrService,
  ) {}

  async resolve(resourceType: string, id: string): Promise<ShareableResource | null> {
    switch (resourceType) {
      case ResourceType.TICKET:
        return this.resolveTicket(id);
      default:
        return null;
    }
  }

  private async resolveTicket(id: string): Promise<ShareableResource | null> {
    const row = await this.prisma.ticket.findUnique({
      where: { id },
      select: {
        id: true,
        organizationId: true,
        status: true,
        nonce: true,
        qrVersion: true,
        eventSessionId: true,
        serial: true,
        seatLabel: true,
        holderName: true,
        booking: { select: { userId: true, reference: true } },
        // Who may share it: the current holder, which after a transfer is not the buyer.
        invites: ACCEPTED_TRANSFERS,
        ticketType: { select: { name: true } },
        eventSession: {
          select: {
            startsAt: true,
            endsAt: true,
            // Whether the show still stands: a cancelled show's ticket shares no live QR.
            status: true,
            screen: {
              select: {
                name: true,
                venue: { select: { timezone: true, country: true } },
                cinema: { select: { name: true, timezone: true, country: true } },
              },
            },
            event: {
              select: {
                title: true,
                experienceType: true,
                status: true,
                cancelledAt: true,
                venue: { select: { name: true, timezone: true, country: true } },
              },
            },
          },
        },
      },
    });
    return row ? new TicketShareableResource(row, this.qr) : null;
  }
}
