import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { database } from '../common/required.js';
import { PRISMA } from '../database/database.module.js';
import {
  Prisma,
  type PrismaClient,
  type Sender,
} from '../generated/prisma/client.js';
import { TelegramPoller } from '../telegram/poller.service.js';
import { TelegramApi } from '../telegram/telegram-api.service.js';
import { botIdOf } from '../telegram/telegram.js';
import { TelegramError } from '../telegram/telegram-error.js';
import { TokenVault } from '../telegram/token-vault.service.js';
import type { SenderInput, SenderParams } from './sender.dto.js';

@Injectable()
export class SendersService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient | null,
    private readonly telegram: TelegramApi,
    private readonly vault: TokenVault,
    private readonly poller: TelegramPoller,
  ) {}

  list(tenantId: string): Promise<Sender[]> {
    return database(this.prisma).sender.findMany({
      where: { tenantId },
      orderBy: { createdAt: 'asc' },
    });
  }

  // The tenant's sender, or a 404: a sender of another tenant is as good as
  // missing.
  async get(tenantId: string, senderId: string): Promise<Sender> {
    const sender = await database(this.prisma).sender.findFirst({
      where: { id: senderId, tenantId },
    });
    if (!sender) throw new NotFoundException('sender not found');

    return sender;
  }

  // Creates or replaces the sender. 409 when the id is another tenant's,
  // the number or bot is registered under another sender, or the sender
  // was on the other channel. A Telegram token is checked with getMe first
  // (400 when Telegram refuses it); then this pod starts polling the bot.
  async put(
    { tenantId, senderId }: SenderParams,
    input: SenderInput,
  ): Promise<{ sender: Sender; created: boolean }> {
    const data =
      input.channel === 'telegram'
        ? await this.telegramFields(input.botToken)
        : {
            phoneNumberId: input.phoneNumberId,
            wabaId: input.wabaId,
            displayPhone: input.displayPhone,
          };
    const result = await database(this.prisma).$transaction(async (tx) => {
      const existing = await tx.sender.findUnique({ where: { id: senderId } });
      if (existing && existing.tenantId !== tenantId) {
        throw new ConflictException('sender id belongs to another tenant');
      }
      if (existing && existing.channel !== input.channel) {
        throw new ConflictException(
          `the sender is on ${existing.channel}: a sender keeps its channel`,
        );
      }
      // Another bot under the same sender starts from its own first update.
      const offset =
        'botId' in data && existing?.botId !== data.botId
          ? { updateOffset: 0 }
          : {};
      try {
        const sender = await tx.sender.upsert({
          where: { id: senderId },
          create: {
            id: senderId,
            tenantId,
            channel: input.channel,
            label: input.label,
            ...data,
          },
          update: { label: input.label, ...data, ...offset },
        });

        return { sender, created: !existing };
      } catch (err) {
        if (
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === 'P2002'
        ) {
          throw new ConflictException(
            input.channel === 'telegram'
              ? 'the bot is registered under another sender'
              : 'the number is registered under another sender',
          );
        }
        throw err;
      }
    });
    if (result.sender.channel === 'telegram') this.poller.wake();

    return result;
  }

  private async telegramFields(token: string) {
    this.vault.assertConfigured();
    let me: { id: number; username: string };
    try {
      me = await this.telegram.getMe(token);
      await this.telegram.deleteWebhook(token);
    } catch (err) {
      if (err instanceof TelegramError && !err.transient) {
        throw new BadRequestException(
          `Telegram refused the token: ${err.message}`,
        );
      }
      throw new BadGatewayException(
        `Telegram: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (String(me.id) !== botIdOf(token)) {
      throw new BadRequestException("the token isn't the bot's getMe reports");
    }

    return {
      botId: String(me.id),
      botUsername: me.username,
      botToken: this.vault.seal(token),
    };
  }

  // 409 while it has messages: they keep their sender for the log.
  async remove({ tenantId, senderId }: SenderParams): Promise<void> {
    const db = database(this.prisma);
    await this.get(tenantId, senderId);
    if (
      await db.message.findFirst({ where: { senderId }, select: { id: true } })
    ) {
      throw new ConflictException('the sender has messages');
    }
    await db.sender.delete({ where: { id: senderId } });
  }
}
