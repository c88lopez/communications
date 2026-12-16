import {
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
import type { SenderInput, SenderParams } from './sender.dto.js';

@Injectable()
export class SendersService {
  constructor(@Inject(PRISMA) private readonly prisma: PrismaClient | null) {}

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

  // Creates or replaces the sender. 409 when the id is another tenant's, or
  // the number is registered under another sender.
  async put(
    { tenantId, senderId }: SenderParams,
    input: SenderInput,
  ): Promise<{ sender: Sender; created: boolean }> {
    const db = database(this.prisma);

    return db.$transaction(async (tx) => {
      const existing = await tx.sender.findUnique({ where: { id: senderId } });
      if (existing && existing.tenantId !== tenantId) {
        throw new ConflictException('sender id belongs to another tenant');
      }
      try {
        const sender = await tx.sender.upsert({
          where: { id: senderId },
          create: { id: senderId, tenantId, ...input },
          update: input,
        });

        return { sender, created: !existing };
      } catch (err) {
        if (
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === 'P2002'
        ) {
          throw new ConflictException(
            'the number is registered under another sender',
          );
        }
        throw err;
      }
    });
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
