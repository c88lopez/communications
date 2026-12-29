import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { ApiKeyGuard } from '../auth/api-key.guard.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { SendersService } from '../senders/senders.service.js';
import { type TenantParams, tenantParams } from '../tenants/tenant.js';
import { type MessageBody, toMessageBody } from './message-body.js';
import {
  type BatchInput,
  batchInput,
  type ContactParams,
  contactParams,
  type ConversationParams,
  conversationParams,
  type ConversationsQuery,
  conversationsQuery,
  type DailyQuery,
  dailyQuery,
  type ListQuery,
  listQuery,
  type SendInput,
  sendInput,
  type WindowQuery,
  windowQuery,
} from './message.dto.js';
import {
  type Conversation,
  type DailyContacts,
  MessagesService,
} from './messages.service.js';

type ConversationBody = Omit<Conversation, 'lastMessage' | 'window'> & {
  lastMessage: MessageBody;
  window: WindowBody;
};

interface WindowBody {
  open: boolean;
  expiresAt: string | null;
}

const windowBody = (w: { open: boolean; expiresAt: Date | null }) => ({
  open: w.open,
  expiresAt: w.expiresAt?.toISOString() ?? null,
});

@Controller('tenants/:tenantId')
@UseGuards(ApiKeyGuard)
export class MessagesController {
  constructor(
    private readonly messages: MessagesService,
    private readonly senders: SendersService,
  ) {}

  // 201 with the queued message, or 200 with the one an earlier request
  // made with the same idempotency key.
  @Post('messages')
  async send(
    @Param(new ZodPipe(tenantParams)) { tenantId }: TenantParams,
    @Body(new ZodPipe(sendInput)) input: SendInput,
    @Res({ passthrough: true }) res: Response,
  ): Promise<MessageBody> {
    const { message, created } = await this.messages.send(tenantId, input);
    res.status(created ? 201 : 200);

    return toMessageBody(message);
  }

  @Post('messages/batch')
  @HttpCode(200)
  async sendBatch(
    @Param(new ZodPipe(tenantParams)) { tenantId }: TenantParams,
    @Body(new ZodPipe(batchInput)) input: BatchInput,
  ): Promise<{ messages: MessageBody[] }> {
    const messages = await this.messages.sendBatch(tenantId, input);

    return { messages: messages.map(toMessageBody) };
  }

  @Get('messages')
  async list(
    @Param(new ZodPipe(tenantParams)) { tenantId }: TenantParams,
    @Query(new ZodPipe(listQuery)) query: ListQuery,
  ): Promise<{ messages: MessageBody[]; nextCursor: string | null }> {
    const page = await this.messages.list(tenantId, query);

    return { ...page, messages: page.messages.map(toMessageBody) };
  }

  @Get('conversations')
  async conversations(
    @Param(new ZodPipe(tenantParams)) { tenantId }: TenantParams,
    @Query(new ZodPipe(conversationsQuery)) query: ConversationsQuery,
  ): Promise<{ conversations: ConversationBody[]; nextBefore: string | null }> {
    const page = await this.messages.conversations(tenantId, query);

    return {
      ...page,
      conversations: page.conversations.map((c) => ({
        ...c,
        lastMessage: toMessageBody(c.lastMessage),
        window: windowBody(c.window),
      })),
    };
  }

  // One conversation: the sender's messages with the contact (a phone on
  // WhatsApp, a chat id on Telegram).
  @Get('conversations/:senderId/:contactId/messages')
  async conversationMessages(
    @Param(new ZodPipe(conversationParams))
    { tenantId, senderId, contactId }: ConversationParams,
    @Query(new ZodPipe(listQuery)) query: ListQuery,
  ): Promise<{ messages: MessageBody[]; nextCursor: string | null }> {
    const sender = await this.senders.get(tenantId, senderId);
    const page = await this.messages.list(tenantId, {
      ...query,
      senderId,
      contacts: [
        {
          channel: sender.channel,
          contactId: this.messages.contactId(sender, contactId),
        },
      ],
    });

    return { ...page, messages: page.messages.map(toMessageBody) };
  }

  @Get('contacts/daily')
  async dailyContacts(
    @Param(new ZodPipe(tenantParams)) { tenantId }: TenantParams,
    @Query(new ZodPipe(dailyQuery)) query: DailyQuery,
  ): Promise<DailyContacts> {
    return this.messages.dailyContacts(tenantId, query);
  }

  @Get('contacts/:contactId/window')
  async window(
    @Param(new ZodPipe(contactParams))
    { tenantId, contactId }: ContactParams,
    @Query(new ZodPipe(windowQuery)) { senderId }: WindowQuery,
  ): Promise<WindowBody> {
    return windowBody(
      await this.messages.window(tenantId, senderId, contactId),
    );
  }
}
