import { Inject, Injectable, Logger } from '@nestjs/common';
import { type Job, UnrecoverableError } from 'bullmq';
import { database } from '../common/required.js';
import { PRISMA } from '../database/database.module.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { GraphError } from '../meta/graph-error.js';
import { GraphService } from '../meta/graph.service.js';
import { isLastAttempt, type TemplateJob } from '../queues/queues.js';
import {
  categoryFromMeta,
  rejectionReason,
  templateStatusFromMeta,
} from '../webhook/webhook.js';
import { TemplatesService } from './templates.service.js';

// Templates still pending after this long are asked about by the hourly
// sync, in case Meta's webhook was missed.
const SYNC_AFTER_MS = 10 * 60 * 1000;

// Submits, edits and deletes templates in Meta, and syncs pending ones.
@Injectable()
export class TemplatesProcessor {
  private readonly log = new Logger(TemplatesProcessor.name);

  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient | null,
    private readonly graph: GraphService,
    private readonly templates: TemplatesService,
  ) {}

  readonly process = async (job: Job<TemplateJob>): Promise<void> => {
    const data = job.data;
    switch (data.action) {
      case 'submit':
      case 'edit':
        return this.submit(job, data.templateId, data.action);
      case 'delete':
        return this.remove(data);
      case 'sync':
        return this.sync();
    }
  };

  private async submit(
    job: Job<TemplateJob>,
    templateId: string,
    action: 'submit' | 'edit',
  ): Promise<void> {
    const db = database(this.prisma);
    const template = await db.template.findUnique({
      where: { id: templateId },
    });
    if (!template) return;
    try {
      if (action === 'edit' && template.metaId) {
        await this.graph.editTemplate(template.metaId, template);

        return;
      }
      const created = await this.graph.createTemplate(template.wabaId, {
        name: template.metaName,
        language: template.language,
        category: template.category,
        body: template.body,
        examples: template.examples,
        buttons: template.buttons,
      });
      await db.template.update({
        where: { id: template.id },
        data: { metaId: created.id },
      });
      await this.templates.applyUpdate({
        metaId: created.id,
        status: templateStatusFromMeta(created.status),
        category: created.category
          ? categoryFromMeta(created.category)
          : undefined,
      });
    } catch (err) {
      if (!(err instanceof GraphError)) throw err;
      if (err.transient && !isLastAttempt(job)) throw err;
      await this.templates.failSubmission(template.id, err.message);
      throw new UnrecoverableError(err.message);
    }
  }

  // Already gone in Meta is as good as deleted.
  private async remove(data: {
    wabaId: string;
    metaName: string;
    metaId: string;
  }): Promise<void> {
    try {
      await this.graph.deleteTemplate(data.wabaId, data.metaName, data.metaId);
    } catch (err) {
      if (err instanceof GraphError && !err.transient) {
        this.log.warn(
          `deleting template ${data.metaId} in Meta: ${err.message}`,
        );

        return;
      }
      throw err;
    }
  }

  private async sync(): Promise<void> {
    const pending = await database(this.prisma).template.findMany({
      where: {
        status: 'pending',
        metaId: { not: null },
        updatedAt: { lt: new Date(Date.now() - SYNC_AFTER_MS) },
      },
      take: 100,
    });
    for (const template of pending) {
      if (!template.metaId) continue;
      const meta = await this.graph.getTemplate(template.metaId);
      await this.templates.applyUpdate({
        metaId: template.metaId,
        status: templateStatusFromMeta(meta.status),
        reason: rejectionReason(meta.rejected_reason),
        category: meta.category ? categoryFromMeta(meta.category) : undefined,
      });
    }
  }
}
