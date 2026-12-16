import { Module } from '@nestjs/common';
import { EventsModule } from '../events/events.module.js';
import { MessagesModule } from '../messages/messages.module.js';
import { TemplatesModule } from '../templates/templates.module.js';
import { InboundProcessor } from './inbound.processor.js';
import { WebhookController } from './webhook.controller.js';
import { WebhookService } from './webhook.service.js';

@Module({
  imports: [EventsModule, MessagesModule, TemplatesModule],
  controllers: [WebhookController],
  providers: [WebhookService, InboundProcessor],
  exports: [InboundProcessor],
})
export class WebhookModule {}
