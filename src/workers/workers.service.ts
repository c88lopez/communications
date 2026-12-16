import {
  BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { type Job, type Processor, Worker } from 'bullmq';
import { Counter } from 'prom-client';
import type { Env } from '../config/env.js';
import { EventsProcessor } from '../events/events.processor.js';
import { MaintenanceProcessor } from '../messages/maintenance.processor.js';
import { OutboundProcessor } from '../messages/outbound.processor.js';
import { MetricsService } from '../metrics/metrics.service.js';
import { QUEUES } from '../queues/queues.module.js';
import { QUEUE_PREFIX, type QueueName, type Queues } from '../queues/queues.js';
import { TemplatesProcessor } from '../templates/templates.processor.js';
import { InboundProcessor } from '../webhook/inbound.processor.js';

const HOUR_MS = 60 * 60 * 1000;

// Runs the queues' jobs in this process, and keeps the scheduled ones
// registered (once for every pod: BullMQ keys a scheduler by its id). Off
// without Redis or with WORKERS_ENABLED=false.
@Injectable()
export class WorkersService
  implements OnApplicationBootstrap, BeforeApplicationShutdown
{
  private readonly log = new Logger(WorkersService.name);
  private readonly workers: Worker[] = [];
  private readonly jobs: Counter<'queue' | 'result'>;

  constructor(
    private readonly config: ConfigService<Env, true>,
    @Inject(QUEUES) private readonly queues: Queues | null,
    private readonly outbound: OutboundProcessor,
    private readonly inbound: InboundProcessor,
    private readonly events: EventsProcessor,
    private readonly templates: TemplatesProcessor,
    private readonly maintenance: MaintenanceProcessor,
    metrics: MetricsService,
  ) {
    this.jobs = new Counter({
      name: 'communications_jobs_total',
      help: 'Jobs finished, by queue and result (completed, failed).',
      labelNames: ['queue', 'result'],
      registers: [metrics.registry],
    });
  }

  async onApplicationBootstrap(): Promise<void> {
    const url = this.config.get('REDIS_URL', { infer: true });
    if (!url || !this.queues) return;
    if (!this.config.get('WORKERS_ENABLED', { infer: true })) return;

    this.start(url, 'outbound', this.outbound.process, {
      concurrency: 5,
      // Across every pod: the limiter is kept in Redis.
      limiter: {
        max: this.config.get('OUTBOUND_RATE_PER_SECOND', { infer: true }),
        duration: 1_000,
      },
    });
    this.start(url, 'inbound', this.inbound.process, { concurrency: 5 });
    if (this.events.configured) {
      this.start(url, 'events', this.events.process, { concurrency: 5 });
    } else {
      this.log.warn(
        'EVENTS_URL or EVENTS_SECRET is unset: events wait in their queue',
      );
    }
    this.start(url, 'templates', this.templates.process, { concurrency: 2 });
    this.start(url, 'maintenance', this.maintenance.process, {
      concurrency: 1,
    });

    try {
      await this.queues.templates.upsertJobScheduler(
        'sync',
        { every: HOUR_MS },
        { name: 'sync', data: { action: 'sync' } },
      );
      await this.queues.maintenance.upsertJobScheduler(
        'retention',
        { pattern: '0 4 * * *' },
        { name: 'retention', data: { action: 'retention' } },
      );
      await this.queues.maintenance.upsertJobScheduler(
        'requeue',
        { every: 5 * 60 * 1000 },
        { name: 'requeue', data: { action: 'requeue' } },
      );
    } catch (err) {
      // Redis down at startup: the next pod start registers them.
      this.log.warn(
        `registering scheduled jobs failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // Before the HTTP server and the database close: close() lets the jobs in
  // progress finish, and they need Postgres.
  async beforeApplicationShutdown(): Promise<void> {
    await Promise.all(this.workers.map((w) => w.close()));
  }

  private start<T>(
    url: string,
    queue: QueueName,
    processor: Processor<T>,
    opts: { concurrency: number; limiter?: { max: number; duration: number } },
  ): void {
    const worker = new Worker<T>(queue, processor, {
      // Workers block on Redis: no retry limit per command.
      connection: { url, maxRetriesPerRequest: null },
      prefix: QUEUE_PREFIX,
      ...opts,
    });
    worker.on('completed', () => this.jobs.inc({ queue, result: 'completed' }));
    // Every failed attempt, retried or not. No job data in the log: it may
    // hold phone numbers and text.
    worker.on('failed', (job: Job<T> | undefined, err: Error) => {
      this.jobs.inc({ queue, result: 'failed' });
      this.log.warn(
        `${queue} job ${job?.id ?? '?'} attempt ${job?.attemptsMade ?? '?'} failed: ${err.message}`,
      );
    });
    worker.on('error', (err: Error) =>
      this.log.warn(`${queue} worker: ${err.message}`),
    );
    this.workers.push(worker);
  }
}
