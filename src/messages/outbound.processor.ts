import { Inject, Injectable } from '@nestjs/common';
import { type Job, UnrecoverableError } from 'bullmq';
import { database } from '../common/required.js';
import { PRISMA } from '../database/database.module.js';
import { eventId } from '../events/event.js';
import { EventsService } from '../events/events.service.js';
import type { Message, PrismaClient } from '../generated/prisma/client.js';
import { GraphError } from '../meta/graph-error.js';
import { GraphService } from '../meta/graph.service.js';
import {
  templateMessageRequest,
  textMessageRequest,
} from '../meta/payloads.js';
import { isLastAttempt, type OutboundJob } from '../queues/queues.js';

// Sends one queued message to Meta. Transient failures are retried by the
// queue; a permanent one, or the last attempt's, marks the message failed.
//
// Meta has no idempotency key: if the process dies after Meta accepted the
// message and before it's marked sent, the retry sends it again. The window
// is the few milliseconds between the two.
@Injectable()
export class OutboundProcessor {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient | null,
    private readonly graph: GraphService,
    private readonly events: EventsService,
  ) {}

  readonly process = async (job: Job<OutboundJob>): Promise<void> => {
    const db = database(this.prisma);
    const message = await db.message.findUnique({
      where: { id: job.data.messageId },
      include: { sender: true, template: true },
    });
    if (message?.status !== 'queued') return;

    let waMessageId: string;
    try {
      if (message.kind === 'template' && !message.template) {
        throw new GraphError('the template was deleted', 404);
      }
      const payload = message.template
        ? templateMessageRequest({
            to: message.contactPhone,
            name: message.template.metaName,
            language: message.template.language,
            variables: message.variables,
            buttonPayloads: message.buttonPayloads,
          })
        : textMessageRequest({ to: message.contactPhone, body: message.body });
      waMessageId = await this.graph.sendMessage(
        message.sender.phoneNumberId,
        payload,
      );
    } catch (err) {
      if (!(err instanceof GraphError)) throw err;
      if (err.transient && !isLastAttempt(job)) throw err;
      await this.finish(message, 'failed', { error: err.message });
      throw new UnrecoverableError(err.message);
    }
    await this.finish(message, 'sent', { waMessageId });
  };

  private async finish(
    message: Message,
    status: 'sent' | 'failed',
    data: { waMessageId?: string; error?: string },
  ): Promise<void> {
    const at = new Date();
    await this.events.emit({
      id: eventId('message.status', message.id, status),
      type: 'message.status',
      tenantId: message.tenantId,
      occurredAt: at.toISOString(),
      data: {
        messageId: message.id,
        status,
        error: data.error ?? null,
        metadata: message.metadata,
      },
    });
    // Only from queued: Meta's own "sent" webhook may have come first.
    await database(this.prisma).message.updateMany({
      where: { id: message.id, status: 'queued' },
      data: {
        status,
        ...data,
        ...(status === 'sent' ? { sentAt: at } : { failedAt: at }),
      },
    });
  }
}
