import { Injectable } from '@nestjs/common';
import { QueueAccess } from '../queues/queues.module.js';
import type { ServiceEvent } from './event.js';

@Injectable()
export class EventsService {
  constructor(private readonly queues: QueueAccess) {}

  // Queued under its id: the same fact emitted twice (a job's retry) is
  // delivered once, as long as BullMQ still has the first (a day).
  async emit(event: ServiceEvent): Promise<void> {
    await this.queues.add('events', event.type, event, { jobId: event.id });
  }
}
