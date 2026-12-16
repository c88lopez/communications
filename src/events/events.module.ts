import { Module } from '@nestjs/common';
import { EventsProcessor } from './events.processor.js';
import { EventsService } from './events.service.js';

@Module({
  providers: [EventsService, EventsProcessor],
  exports: [EventsService, EventsProcessor],
})
export class EventsModule {}
