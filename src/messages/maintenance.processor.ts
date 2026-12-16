import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Job } from 'bullmq';
import { database } from '../common/required.js';
import type { Env } from '../config/env.js';
import { PRISMA } from '../database/database.module.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { QueueAccess } from '../queues/queues.module.js';
import type { MaintenanceJob } from '../queues/queues.js';

const DAY_MS = 24 * 60 * 60 * 1000;

// A queued message this old without being sent probably lost its job (Redis
// failed after the row was saved).
const STUCK_AFTER_MS = 2 * 60 * 1000;

@Injectable()
export class MaintenanceProcessor {
  private readonly log = new Logger(MaintenanceProcessor.name);
  private readonly retentionDays: number;

  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient | null,
    private readonly queues: QueueAccess,
    config: ConfigService<Env, true>,
  ) {
    this.retentionDays = config.get('MESSAGE_RETENTION_DAYS', { infer: true });
  }

  readonly process = async (job: Job<MaintenanceJob>): Promise<void> => {
    if (job.data.action === 'retention') return this.retention();

    return this.requeue();
  };

  // Messages are kept MESSAGE_RETENTION_DAYS (12 months).
  private async retention(): Promise<void> {
    const before = new Date(Date.now() - this.retentionDays * DAY_MS);
    const { count } = await database(this.prisma).message.deleteMany({
      where: { createdAt: { lt: before } },
    });
    if (count > 0) this.log.log(`deleted ${count} messages past retention`);
  }

  // Adds the job again under the message's id: a job BullMQ still has is
  // left alone.
  private async requeue(): Promise<void> {
    const stuck = await database(this.prisma).message.findMany({
      where: {
        status: 'queued',
        createdAt: { lt: new Date(Date.now() - STUCK_AFTER_MS) },
      },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: 500,
    });
    await this.queues.addBulk(
      'outbound',
      stuck.map(({ id }) => ({
        name: 'send',
        data: { messageId: id },
        opts: { jobId: id },
      })),
    );
  }
}
