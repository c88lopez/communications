import { Module } from '@nestjs/common';
import { EventsModule } from '../events/events.module.js';
import { MessagesModule } from '../messages/messages.module.js';
import { MetricsModule } from '../metrics/metrics.module.js';
import { TemplatesModule } from '../templates/templates.module.js';
import { WebhookModule } from '../webhook/webhook.module.js';
import { WorkersService } from './workers.service.js';

@Module({
  imports: [
    EventsModule,
    MessagesModule,
    MetricsModule,
    TemplatesModule,
    WebhookModule,
  ],
  providers: [WorkersService],
})
export class WorkersModule {}
