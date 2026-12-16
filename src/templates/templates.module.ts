import { Module } from '@nestjs/common';
import { EventsModule } from '../events/events.module.js';
import { TemplatesController } from './templates.controller.js';
import { TemplatesProcessor } from './templates.processor.js';
import { TemplatesService } from './templates.service.js';

@Module({
  imports: [EventsModule],
  controllers: [TemplatesController],
  providers: [TemplatesService, TemplatesProcessor],
  exports: [TemplatesService, TemplatesProcessor],
})
export class TemplatesModule {}
