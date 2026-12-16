import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Job } from 'bullmq';
import type { Env } from '../config/env.js';
import type { EventJob } from '../queues/queues.js';
import { signedHeaders } from './signing.js';

const TIMEOUT_MS = 10_000;

// Delivers one event to EVENTS_URL, signed with EVENTS_SECRET. Anything but
// a 2xx is retried (the queue's backoff), so the receiver can answer 5xx to
// get an event again later.
@Injectable()
export class EventsProcessor {
  private readonly url?: string;
  private readonly secret?: string;

  constructor(config: ConfigService<Env, true>) {
    this.url = config.get('EVENTS_URL', { infer: true });
    this.secret = config.get('EVENTS_SECRET', { infer: true });
  }

  // Without both, the events worker doesn't start and events wait.
  get configured(): boolean {
    return this.url !== undefined && this.secret !== undefined;
  }

  readonly process = async (job: Job<EventJob>): Promise<void> => {
    if (!this.url || !this.secret) throw new Error('events are not configured');
    const body = JSON.stringify(job.data);
    const res = await fetch(this.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...signedHeaders(this.secret, body),
      },
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(`the events receiver answered ${res.status}`);
    }
  };
}
