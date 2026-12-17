import { Inject, Injectable } from '@nestjs/common';
import { type Job, UnrecoverableError } from 'bullmq';
import { database } from '../common/required.js';
import { PRISMA } from '../database/database.module.js';
import { eventId } from '../events/event.js';
import { EventsService } from '../events/events.service.js';
import type {
  Message,
  PrismaClient,
  Sender,
  Template,
} from '../generated/prisma/client.js';
import { GraphError } from '../meta/graph-error.js';
import { GraphService } from '../meta/graph.service.js';
import {
  templateMessageRequest,
  textMessageRequest,
} from '../meta/payloads.js';
import { isLastAttempt, type OutboundJob } from '../queues/queues.js';
import { TelegramApi } from '../telegram/telegram-api.service.js';
import {
  messageExternalId,
  sendMessageRequest,
  storedButtons,
} from '../telegram/telegram.js';
import { TelegramError } from '../telegram/telegram-error.js';
import { TokenVault } from '../telegram/token-vault.service.js';

type Queued = Message & { sender: Sender; template: Template | null };

// Sends one queued message to Meta or Telegram. Transient failures are
// retried by the queue; a permanent one, or the last attempt's, marks the
// message failed.
//
// Neither has an idempotency key: if the process dies after the message was
// accepted and before it's marked sent, the retry sends it again. The window
// is the few milliseconds between the two.
@Injectable()
export class OutboundProcessor {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient | null,
    private readonly graph: GraphService,
    private readonly telegram: TelegramApi,
    private readonly vault: TokenVault,
    private readonly events: EventsService,
  ) {}

  readonly process = async (job: Job<OutboundJob>): Promise<void> => {
    const db = database(this.prisma);
    const message = await db.message.findUnique({
      where: { id: job.data.messageId },
      include: { sender: true, template: true },
    });
    if (message?.status !== 'queued') return;

    let externalId: string;
    try {
      externalId =
        message.channel === 'telegram'
          ? await this.sendTelegram(message)
          : await this.sendWhatsApp(message);
    } catch (err) {
      if (!(err instanceof GraphError || err instanceof TelegramError)) {
        throw err;
      }
      if (err.transient && !isLastAttempt(job)) throw err;
      await this.finish(message, 'failed', { error: err.message });
      throw new UnrecoverableError(err.message);
    }
    await this.finish(message, 'sent', { externalId });
  };

  // Meta's id for the message (wamid...).
  private async sendWhatsApp(message: Queued): Promise<string> {
    if (message.kind === 'template' && !message.template) {
      throw new GraphError('the template was deleted', 404);
    }
    const payload = message.template
      ? templateMessageRequest({
          to: message.contactId,
          name: message.template.metaName,
          language: message.template.language,
          variables: message.variables,
          buttonPayloads: message.buttonPayloads,
        })
      : textMessageRequest({ to: message.contactId, body: message.body });

    return this.graph.sendMessage(message.sender.phoneNumberId!, payload);
  }

  // Telegram's id for the message, made unique across chats and bots.
  private async sendTelegram(message: Queued): Promise<string> {
    const { botToken, botId } = message.sender;
    if (!botToken || !botId) {
      throw new TelegramError('the sender is not a Telegram bot', 400);
    }
    const messageId = await this.telegram.sendMessage(
      this.vault.open(botToken),
      sendMessageRequest(
        message.contactId,
        message.body,
        storedButtons(message.buttons),
      ),
    );

    return messageExternalId(botId, message.contactId, messageId);
  }

  private async finish(
    message: Message,
    status: 'sent' | 'failed',
    data: { externalId?: string; error?: string },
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
