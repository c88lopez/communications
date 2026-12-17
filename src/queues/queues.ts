import type { DefaultJobOptions, Queue } from 'bullmq';
import type { TelegramUpdate } from '../telegram/telegram.js';
import type { WebhookPayload } from '../webhook/webhook.js';
import type { ServiceEvent } from '../events/event.js';

// Every BullMQ key starts with it: Redis is shared with other apps. BullMQ
// adds the separator.
export const QUEUE_PREFIX = 'communications';

export const QUEUE_NAMES = [
  'outbound',
  'inbound',
  'events',
  'templates',
  'maintenance',
] as const;
export type QueueName = (typeof QUEUE_NAMES)[number];

// One job per message to send; its id is the message's, so adding it twice
// (a retried request, the requeue job) never sends twice.
export interface OutboundJob {
  messageId: string;
}

// A webhook POST, as Meta sent it, already checked against its signature
// (no channel: jobs queued before Telegram existed have none), or one
// update a Telegram bot was polled for.
export type InboundJob =
  | { channel?: 'whatsapp'; payload: WebhookPayload }
  | { channel: 'telegram'; senderId: string; update: TelegramUpdate };

export type EventJob = ServiceEvent;

export type TemplateJob =
  | { action: 'submit' | 'edit'; templateId: string }
  | { action: 'delete'; wabaId: string; metaName: string; metaId: string }
  | { action: 'sync' };

export type MaintenanceJob = { action: 'retention' | 'requeue' };

export interface JobData {
  outbound: OutboundJob;
  inbound: InboundJob;
  events: EventJob;
  templates: TemplateJob;
  maintenance: MaintenanceJob;
}

export type Queues = { [N in QueueName]: Queue<JobData[N]> };

// Kept a while after finishing, for inspection and so a job id stays taken
// (BullMQ only deduplicates ids it still has): a day for done jobs, a week
// for failed ones. Bounded in number too, since Redis has no eviction.
const KEEP_COMPLETED = { age: 24 * 3600, count: 10_000 };
const KEEP_FAILED = { age: 7 * 24 * 3600, count: 10_000 };

export const JOB_OPTIONS: Record<QueueName, DefaultJobOptions> = {
  // About 1s, 2s, 4s, 8s between attempts: a minute of Meta trouble.
  outbound: {
    attempts: 5,
    backoff: { type: 'exponential', delay: 1_000 },
    removeOnComplete: KEEP_COMPLETED,
    removeOnFail: KEEP_FAILED,
  },
  inbound: {
    attempts: 5,
    backoff: { type: 'exponential', delay: 1_000 },
    removeOnComplete: KEEP_COMPLETED,
    removeOnFail: KEEP_FAILED,
  },
  // From 5s up to about 40 minutes in total: padel-admin restarting or
  // being deployed shouldn't lose an event.
  events: {
    attempts: 10,
    backoff: { type: 'exponential', delay: 5_000 },
    removeOnComplete: KEEP_COMPLETED,
    removeOnFail: KEEP_FAILED,
  },
  templates: {
    attempts: 5,
    backoff: { type: 'exponential', delay: 10_000 },
    removeOnComplete: KEEP_COMPLETED,
    removeOnFail: KEEP_FAILED,
  },
  maintenance: {
    attempts: 3,
    backoff: { type: 'exponential', delay: 60_000 },
    removeOnComplete: { age: 7 * 24 * 3600, count: 100 },
    removeOnFail: KEEP_FAILED,
  },
};

// Whether this attempt is the job's last: a transient failure on it is
// final too.
export function isLastAttempt(job: {
  attemptsMade: number;
  opts: { attempts?: number };
}): boolean {
  return job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
}
