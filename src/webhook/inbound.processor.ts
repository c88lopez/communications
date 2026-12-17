import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { database } from '../common/required.js';
import { PRISMA } from '../database/database.module.js';
import { eventId } from '../events/event.js';
import { EventsService } from '../events/events.service.js';
import type { PrismaClient, Sender } from '../generated/prisma/client.js';
import { toMessageBody } from '../messages/message-body.js';
import { MessagesService } from '../messages/messages.service.js';
import type { InboundJob } from '../queues/queues.js';
import { TelegramApi } from '../telegram/telegram-api.service.js';
import { parseUpdate, type TelegramUpdate } from '../telegram/telegram.js';
import { TokenVault } from '../telegram/token-vault.service.js';
import { TemplatesService } from '../templates/templates.service.js';
import { type InboundMessage, parseWebhook } from './webhook.js';

// A customer's message on either channel, as stored.
interface Received {
  externalId: string;
  contactId: string;
  contactName?: string;
  receivedAt: Date;
  kind: InboundMessage['kind'] | 'contact';
  body: string;
  buttonPayload?: string;
  replyToExternalId?: string;
}

// Applies what the channels report: a WhatsApp webhook payload (the
// customers' messages, delivery statuses, template reviews) or an update a
// Telegram bot was polled for. Every step can run twice (a retried job, Meta
// delivering again) without effect.
@Injectable()
export class InboundProcessor {
  private readonly log = new Logger(InboundProcessor.name);

  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient | null,
    private readonly messages: MessagesService,
    private readonly templates: TemplatesService,
    private readonly events: EventsService,
    private readonly telegram: TelegramApi,
    private readonly vault: TokenVault,
  ) {}

  readonly process = async (job: Job<InboundJob>): Promise<void> => {
    const { data } = job;
    if (data.channel === 'telegram') {
      return this.receiveTelegram(data.senderId, data.update);
    }
    const parsed = parseWebhook(data.payload);
    for (const message of parsed.messages) await this.receiveWhatsApp(message);
    for (const status of parsed.statuses)
      await this.messages.applyStatus(status);
    for (const update of parsed.templates) {
      await this.templates.applyUpdate(update);
    }
  };

  private async receiveWhatsApp(inbound: InboundMessage): Promise<void> {
    const sender = await database(this.prisma).sender.findUnique({
      where: { phoneNumberId: inbound.phoneNumberId },
    });
    if (!sender) {
      // No phone numbers or text in logs: only Meta's id for the number.
      this.log.warn(
        `message for unregistered number ${inbound.phoneNumberId} dropped`,
      );

      return;
    }
    await this.store(sender, { ...inbound, contactId: inbound.from });
  }

  private async receiveTelegram(
    senderId: string,
    update: TelegramUpdate,
  ): Promise<void> {
    const sender = await database(this.prisma).sender.findUnique({
      where: { id: senderId },
    });
    if (!sender?.botId || !sender.botToken) {
      this.log.warn(`update for removed bot ${senderId} dropped`);

      return;
    }
    const inbound = parseUpdate(update, sender.botId);
    if (!inbound) return;
    await this.store(sender, { ...inbound, contactId: inbound.chatId });
    if (inbound.callbackQueryId) {
      // Stops the button's spinner. Telegram forgets a query after a while,
      // and a retry would answer it again: neither matters.
      await this.telegram
        .answerCallbackQuery(
          this.vault.open(sender.botToken),
          inbound.callbackQueryId,
        )
        .catch((err: unknown) =>
          this.log.warn(
            `answering a button press on bot ${sender.id} failed: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
    }
  }

  // Saved once (externalId is unique), and its event queued every time:
  // the event's id makes a second one a no-op, and a retry after a failure
  // between the two still sends it.
  private async store(sender: Sender, inbound: Received): Promise<void> {
    const db = database(this.prisma);
    await db.message.createMany({
      data: [
        {
          tenantId: sender.tenantId,
          senderId: sender.id,
          channel: sender.channel,
          direction: 'in',
          contactId: inbound.contactId,
          contactName: inbound.contactName,
          kind: inbound.kind,
          body: inbound.body,
          buttonPayload: inbound.buttonPayload,
          replyToExternalId: inbound.replyToExternalId,
          externalId: inbound.externalId,
          status: 'received',
          createdAt: inbound.receivedAt,
        },
      ],
      skipDuplicates: true,
    });
    const message = await db.message.findUnique({
      where: { externalId: inbound.externalId },
    });
    if (!message) return;
    const replyTo = inbound.replyToExternalId
      ? await db.message.findFirst({
          where: {
            externalId: inbound.replyToExternalId,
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
