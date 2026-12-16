import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { database } from '../common/required.js';
import { PRISMA } from '../database/database.module.js';
import { eventId } from '../events/event.js';
import { EventsService } from '../events/events.service.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { toMessageBody } from '../messages/message-body.js';
import { MessagesService } from '../messages/messages.service.js';
import type { InboundJob } from '../queues/queues.js';
import { TemplatesService } from '../templates/templates.service.js';
import { type InboundMessage, parseWebhook } from './webhook.js';

// Applies a webhook payload: stores the customers' messages, moves the
// service's messages along their statuses, and updates templates. Every
// step can run twice (a retried job, Meta delivering again) without effect.
@Injectable()
export class InboundProcessor {
  private readonly log = new Logger(InboundProcessor.name);

  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient | null,
    private readonly messages: MessagesService,
    private readonly templates: TemplatesService,
    private readonly events: EventsService,
  ) {}

  readonly process = async (job: Job<InboundJob>): Promise<void> => {
    const parsed = parseWebhook(job.data.payload);
    for (const message of parsed.messages) await this.receive(message);
    for (const status of parsed.statuses)
      await this.messages.applyStatus(status);
    for (const update of parsed.templates) {
      await this.templates.applyUpdate(update);
    }
  };

  // Saved once (waMessageId is unique), and its event queued every time:
  // the event's id makes a second one a no-op, and a retry after a failure
  // between the two still sends it.
  private async receive(inbound: InboundMessage): Promise<void> {
    const db = database(this.prisma);
    const sender = await db.sender.findUnique({
      where: { phoneNumberId: inbound.phoneNumberId },
    });
    if (!sender) {
      // No phone numbers or text in logs: only Meta's id for the number.
      this.log.warn(
        `message for unregistered number ${inbound.phoneNumberId} dropped`,
      );

      return;
    }
    await db.message.createMany({
      data: [
        {
          tenantId: sender.tenantId,
          senderId: sender.id,
          direction: 'in',
          contactPhone: inbound.from,
          contactName: inbound.contactName,
          kind: inbound.kind,
          body: inbound.body,
          buttonPayload: inbound.buttonPayload,
          replyToWaId: inbound.replyToWaId,
          waMessageId: inbound.waMessageId,
          status: 'received',
          createdAt: inbound.receivedAt,
        },
      ],
      skipDuplicates: true,
    });
    const message = await db.message.findUnique({
      where: { waMessageId: inbound.waMessageId },
    });
    if (!message) return;
    const replyTo = inbound.replyToWaId
      ? await db.message.findFirst({
          where: {
            waMessageId: inbound.replyToWaId,
            tenantId: sender.tenantId,
          },
          select: { id: true, metadata: true },
        })
      : null;
    await this.events.emit({
      id: eventId('message.received', message.id),
      type: 'message.received',
      tenantId: message.tenantId,
      occurredAt: message.createdAt.toISOString(),
      data: {
        message: toMessageBody(message),
        replyTo: replyTo
          ? { messageId: replyTo.id, metadata: replyTo.metadata }
          : null,
      },
    });
  }
}
