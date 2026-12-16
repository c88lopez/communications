import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { database } from '../common/required.js';
import { PRISMA } from '../database/database.module.js';
import { eventId } from '../events/event.js';
import { EventsService } from '../events/events.service.js';
import {
  Prisma,
  type PrismaClient,
  type Template,
} from '../generated/prisma/client.js';
import { QueueAccess } from '../queues/queues.module.js';
import type { TemplateUpdate } from '../webhook/webhook.js';
import type {
  TemplateEdit,
  TemplateInput,
  TemplateParams,
} from './template.dto.js';

@Injectable()
export class TemplatesService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient | null,
    private readonly queues: QueueAccess,
    private readonly events: EventsService,
  ) {}

  list(tenantId: string): Promise<Template[]> {
    return database(this.prisma).template.findMany({
      where: { tenantId },
      orderBy: { createdAt: 'asc' },
    });
  }

  async get({ tenantId, templateId }: TemplateParams): Promise<Template> {
    const template = await database(this.prisma).template.findFirst({
      where: { id: templateId, tenantId },
    });
    if (!template) throw new NotFoundException('template not found');

    return template;
  }

  // Saved pending, then submitted to Meta by the templates queue. 409 when
  // the WABA already has the name in that language.
  async create(tenantId: string, input: TemplateInput): Promise<Template> {
    const { name, ...rest } = input;
    let template: Template;
    try {
      template = await database(this.prisma).template.create({
        data: { tenantId, metaName: name, ...rest },
      });
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictException(
          'the WABA already has a template with that name and language',
        );
      }
      throw err;
    }
    await this.queues.add('templates', 'submit', {
      action: 'submit',
      templateId: template.id,
    });

    return template;
  }

  // Back to pending, and submitted again: Meta reviews the new content.
  // Meta doesn't let a submitted template change its category.
  async edit(params: TemplateParams, input: TemplateEdit): Promise<Template> {
    const current = await this.get(params);
    if (current.metaId && input.category !== current.category) {
      throw new ConflictException(
        "a submitted template's category can't change: create another",
      );
    }
    const template = await database(this.prisma).template.update({
      where: { id: current.id },
      data: { ...input, status: 'pending', rejectionReason: null },
    });
    await this.queues.add('templates', current.metaId ? 'edit' : 'submit', {
      action: current.metaId ? 'edit' : 'submit',
      templateId: template.id,
    });

    return template;
  }

  // Gone at once here; Meta's copy is deleted by the templates queue.
  // Messages sent with it keep their text.
  async remove(params: TemplateParams): Promise<void> {
    const template = await this.get(params);
    await database(this.prisma).template.delete({ where: { id: template.id } });
    if (template.metaId) {
      await this.queues.add('templates', 'delete', {
        action: 'delete',
        wabaId: template.wabaId,
        metaName: template.metaName,
        metaId: template.metaId,
      });
    }
  }

  // Meta's word on a template (a webhook, a submission's answer, the hourly
  // sync), applied when it changes something.
  async applyUpdate(update: TemplateUpdate): Promise<void> {
    const template = await database(this.prisma).template.findUnique({
      where: { metaId: update.metaId },
    });
    if (!template) return;
    const status = update.status ?? template.status;
    await this.change(template, {
      status,
      category: update.category ?? template.category,
      rejectionReason:
        status === 'rejected'
          ? (update.reason ?? template.rejectionReason)
          : null,
    });
  }

  // A submission Meta refused outright (a duplicate name, a malformed
  // body): rejected, with Meta's message as the reason.
  async failSubmission(templateId: string, reason: string): Promise<void> {
    const template = await database(this.prisma).template.findUnique({
      where: { id: templateId },
    });
    if (!template) return;
    await this.change(template, {
      status: 'rejected',
      category: template.category,
      rejectionReason: reason,
    });
  }

  // The event is queued before the row changes, so a failure between the
  // two is retried with the event already on its way rather than lost. Its
  // id has the row's updatedAt from before the change: the same on a retry,
  // different on the next real change.
  private async change(
    template: Template,
    next: Pick<Template, 'status' | 'category' | 'rejectionReason'>,
  ): Promise<void> {
    if (
      next.status === template.status &&
      next.category === template.category &&
      next.rejectionReason === template.rejectionReason
    ) {
      return;
    }
    await this.events.emit({
      id: eventId(
        'template.status',
        template.id,
        next.status,
        String(template.updatedAt.getTime()),
      ),
      type: 'template.status',
      tenantId: template.tenantId,
      occurredAt: new Date().toISOString(),
      data: { templateId: template.id, ...next },
    });
    await database(this.prisma).template.update({
      where: { id: template.id },
      data: next,
    });
  }
}
