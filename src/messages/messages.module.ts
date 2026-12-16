import { Module } from '@nestjs/common';
import { EventsModule } from '../events/events.module.js';
import { SendersModule } from '../senders/senders.module.js';
import { MaintenanceProcessor } from './maintenance.processor.js';
import { MessagesController } from './messages.controller.js';
import { MessagesService } from './messages.service.js';
import { OutboundProcessor } from './outbound.processor.js';

@Module({
  imports: [EventsModule, SendersModule],
  controllers: [MessagesController],
  providers: [MessagesService, OutboundProcessor, MaintenanceProcessor],
  exports: [MessagesService, OutboundProcessor, MaintenanceProcessor],
})
export class MessagesModule {}
