import {
  Global,
  Inject,
  Injectable,
  Logger,
  Module,
  OnApplicationShutdown,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { type JobsOptions, Queue } from 'bullmq';
import { Gauge } from 'prom-client';
import type { Env } from '../config/env.js';
import { MetricsModule } from '../metrics/metrics.module.js';
import { MetricsService } from '../metrics/metrics.service.js';
import {
  type JobData,
  JOB_OPTIONS,
  QUEUE_NAMES,
  QUEUE_PREFIX,
  type QueueName,
  type Queues,
} from './queues.js';

export const QUEUES = Symbol('QUEUES');

const COUNTED_STATES = [
  'waiting',
  'active',
  'delayed',
  'failed',
  'prioritized',
] as const;

// Adds jobs for the API and the workers: a 503 when Redis isn't configured
// or doesn't answer, rather than a 500.
@Injectable()
export class QueueAccess {
  constructor(@Inject(QUEUES) private readonly queues: Queues | null) {}

  async add<N extends QueueName>(
    queue: N,
    jobName: string,
    data: JobData[N],
    opts?: JobsOptions,
  ): Promise<void> {
    await this.addBulk(queue, [{ name: jobName, data, opts }]);
  }

  async addBulk<N extends QueueName>(
    queue: N,
    jobs: { name: string; data: JobData[N]; opts?: JobsOptions }[],
  ): Promise<void> {
    if (!this.queues) {
      throw new ServiceUnavailableException('Redis is not configured');
    }
    if (jobs.length === 0) return;
    // BullMQ's generics can't follow N through the mapped type.
    const target = this.queues[queue] as unknown as Queue<JobData[N]>;
    try {
      await target.addBulk(jobs as never);
    } catch (err) {
      throw new ServiceUnavailableException(
        `Redis: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

// The queues the API and the workers add jobs to, null when REDIS_URL is
// unset. Commands fail at once while Redis is unreachable
// (enableOfflineQueue: false), so a request gets a 503 instead of hanging.
@Global()
@Module({
  imports: [MetricsModule],
  providers: [
    {
      provide: QUEUES,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>): Queues | null => {
        const url = config.get('REDIS_URL', { infer: true });
        if (!url) return null;
        const log = new Logger('Queues');
        const queues = Object.fromEntries(
          QUEUE_NAMES.map((name) => {
            const queue = new Queue(name, {
              connection: { url, enableOfflineQueue: false },
              prefix: QUEUE_PREFIX,
              defaultJobOptions: JOB_OPTIONS[name],
            });
            queue.on('error', (err: Error) =>
              log.warn(`${name} queue: ${err.message}`),
            );

            return [name, queue];
          }),
        );

        return queues as Queues;
      },
    },
    QueueAccess,
  ],
  exports: [QUEUES, QueueAccess],
})
export class QueuesModule implements OnApplicationShutdown {
  constructor(
    @Inject(QUEUES) private readonly queues: Queues | null,
    metrics: MetricsService,
  ) {
    if (!queues) return;
    // Read from Redis on each scrape.
    new Gauge({
      name: 'communications_queue_jobs',
      help: 'Jobs in each queue, by state.',
      labelNames: ['queue', 'state'],
      registers: [metrics.registry],
      async collect() {
        for (const name of QUEUE_NAMES) {
          const counts = await queues[name]
            .getJobCounts(...COUNTED_STATES)
            .catch(() => null);
          if (!counts) continue;
          for (const state of COUNTED_STATES) {
            this.set({ queue: name, state }, counts[state] ?? 0);
          }
        }
      },
    });
  }

  async onApplicationShutdown(): Promise<void> {
    if (!this.queues) return;
    await Promise.all(
      Object.values(this.queues).map((queue: Queue) => queue.close()),
    );
  }
}
