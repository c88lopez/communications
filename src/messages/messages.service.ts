import {
  BadRequestException,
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
  type Message,
  Prisma,
  type PrismaClient,
  type Sender,
  type Template,
} from '../generated/prisma/client.js';
import { GraphService } from '../meta/graph.service.js';
import { renderBody, variableCount } from '../meta/payloads.js';
import { QueueAccess } from '../queues/queues.module.js';
import { SendersService } from '../senders/senders.service.js';
import type { StatusUpdate } from '../webhook/webhook.js';
import {
  advances,
  type Cursor,
  encodeCursor,
  type OutboundStatus,
  serviceWindow,
  statusTimestampField,
} from './message.js';
import type {
  BatchInput,
  ConversationsQuery,
  ListQuery,
  SendInput,
} from './message.dto.js';

export interface Conversation {
  senderId: string;
  contactPhone: string;
  contactName: string | null;
  lastMessage: Message;
  window: { open: boolean; expiresAt: Date | null };
}

const isUniqueViolation = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';

@Injectable()
export class MessagesService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient | null,
    private readonly senders: SendersService,
    private readonly queues: QueueAccess,
    private readonly events: EventsService,
    private readonly graph: GraphService,
  ) {}

  // Saves the message queued and adds its job. With a key already used, the
  // first message is returned instead (created: false), and its job added
  // again in case the first request failed before adding it: the job's id is
  // the message's, so it's never sent twice.
  async send(
    tenantId: string,
    input: SendInput,
  ): Promise<{ message: Message; created: boolean }> {
    this.graph.assertConfigured();
    const db = database(this.prisma);
    const sender = await this.senders.get(tenantId, input.senderId);
    if (input.idempotencyKey) {
      const existing = await this.byKey(tenantId, input.idempotencyKey);
      if (existing) return this.requeued(existing);
    }

    let data: Prisma.MessageUncheckedCreateInput;
    if (input.template) {
      const template = await this.sendableTemplate(
        tenantId,
        input.template.id,
        sender,
      );
      checkValues(template, input.template);
      data = {
        kind: 'template',
        templateId: template.id,
        body: renderBody(template.body, input.template.variables),
        variables: input.template.variables,
        buttonPayloads: input.template.buttonPayloads,
      } as Prisma.MessageUncheckedCreateInput;
    } else {
      const window = await this.window(tenantId, sender.id, input.to);
      if (!window.open) {
        throw new ConflictException(
          'the 24-hour window is closed: only templates can be sent',
        );
      }
      data = {
        kind: 'text',
        body: input.text,
      } as Prisma.MessageUncheckedCreateInput;
    }

    let message: Message;
    try {
      message = await db.message.create({
        data: {
          ...data,
          tenantId,
          senderId: sender.id,
          direction: 'out',
          contactPhone: input.to,
          status: 'queued',
          metadata: input.metadata,
          idempotencyKey: input.idempotencyKey,
        },
      });
    } catch (err) {
      // Two requests with the same key at once: the other one won.
      if (isUniqueViolation(err) && input.idempotencyKey) {
        const existing = await this.byKey(tenantId, input.idempotencyKey);
        if (existing) return this.requeued(existing);
      }
      throw err;
    }
    await this.enqueue([message]);

    return { message, created: true };
  }

  // Every recipient's message, in the batch's order, whether this call or
  // an earlier one with the same keys created it.
  async sendBatch(tenantId: string, input: BatchInput): Promise<Message[]> {
    this.graph.assertConfigured();
    const db = database(this.prisma);
    const sender = await this.senders.get(tenantId, input.senderId);
    const template = await this.sendableTemplate(
      tenantId,
      input.templateId,
      sender,
    );
    input.recipients.forEach((r) => checkValues(template, r));

    await db.message.createMany({
      data: input.recipients.map((r) => ({
        tenantId,
        senderId: sender.id,
        direction: 'out' as const,
        contactPhone: r.to,
        kind: 'template' as const,
        templateId: template.id,
        body: renderBody(template.body, r.variables),
        variables: r.variables,
        buttonPayloads: r.buttonPayloads,
        status: 'queued' as const,
        metadata: r.metadata,
        idempotencyKey: r.idempotencyKey,
      })),
      skipDuplicates: true,
    });
    const keys = input.recipients.map((r) => r.idempotencyKey);
    const messages = await db.message.findMany({
      where: { tenantId, idempotencyKey: { in: keys } },
    });
    const byKey = new Map(messages.map((m) => [m.idempotencyKey, m]));
    const ordered = keys
      .map((key) => byKey.get(key))
      .filter((m): m is Message => m !== undefined);
    await this.enqueue(ordered.filter((m) => m.status === 'queued'));

    return ordered;
  }

  // Newest first. The metadata filter is containment (metadata @> {...}),
  // which the GIN index serves, so it's a raw query for the ids, then the
  // rows.
  async list(
    tenantId: string,
    query: Omit<ListQuery, 'contactPhone'> & { contactPhone?: string },
  ): Promise<{ messages: Message[]; nextCursor: string | null }> {
    const db = database(this.prisma);
    const conditions = [Prisma.sql`tenant_id = ${tenantId}`];
    if (query.senderId) {
      conditions.push(Prisma.sql`sender_id = ${query.senderId}`);
    }
    if (query.contactPhone) {
      conditions.push(Prisma.sql`contact_phone = ${query.contactPhone}`);
    }
    if (query.direction) {
      conditions.push(Prisma.sql`direction = ${query.direction}::direction`);
    }
    if (Object.keys(query.metadata).length > 0) {
      conditions.push(
        Prisma.sql`metadata @> ${JSON.stringify(query.metadata)}::jsonb`,
      );
    }
    if (query.cursor) {
      conditions.push(
        Prisma.sql`(created_at, id) < (${query.cursor.createdAt}, ${query.cursor.id}::uuid)`,
      );
    }
    const rows = await db.$queryRaw<{ id: string }[]>`
      SELECT id FROM messages
      WHERE ${Prisma.join(conditions, ' AND ')}
      ORDER BY created_at DESC, id DESC
      LIMIT ${query.limit + 1}`;
    const page = rows.slice(0, query.limit).map((r) => r.id);
    const found = await db.message.findMany({ where: { id: { in: page } } });
    const byId = new Map(found.map((m) => [m.id, m]));
    const messages = page
      .map((id) => byId.get(id))
      .filter((m): m is Message => m !== undefined);
    const last = messages.at(-1);

    return {
      messages,
      nextCursor:
        rows.length > query.limit && last ? encodeCursor(cursorOf(last)) : null,
    };
  }

  // One per sender and contact, the most recent first.
  async conversations(
    tenantId: string,
    query: ConversationsQuery,
  ): Promise<{ conversations: Conversation[]; nextBefore: string | null }> {
    const db = database(this.prisma);
    const senderFilter = query.senderId
      ? Prisma.sql`AND sender_id = ${query.senderId}`
      : Prisma.empty;
    const beforeFilter = query.before
      ? Prisma.sql`WHERE created_at < ${query.before}`
      : Prisma.empty;
    const rows = await db.$queryRaw<
      {
        id: string;
        sender_id: string;
        contact_phone: string;
        created_at: Date;
      }[]
    >`
      SELECT id, sender_id, contact_phone, created_at FROM (
        SELECT DISTINCT ON (sender_id, contact_phone)
          id, sender_id, contact_phone, created_at
        FROM messages
        WHERE tenant_id = ${tenantId} ${senderFilter}
        ORDER BY sender_id, contact_phone, created_at DESC, id DESC
      ) latest
      ${beforeFilter}
      ORDER BY created_at DESC, id DESC
      LIMIT ${query.limit + 1}`;
    const page = rows.slice(0, query.limit);
    if (page.length === 0) return { conversations: [], nextBefore: null };

    const pairs = Prisma.join(
      page.map((r) => Prisma.sql`(${r.sender_id}, ${r.contact_phone})`),
    );
    const details = await db.$queryRaw<
      {
        sender_id: string;
        contact_phone: string;
        last_inbound_at: Date | null;
        contact_name: string | null;
      }[]
    >`
      SELECT sender_id, contact_phone,
        max(created_at) FILTER (WHERE direction = 'in') AS last_inbound_at,
        (array_agg(contact_name ORDER BY created_at DESC)
          FILTER (WHERE contact_name IS NOT NULL))[1] AS contact_name
      FROM messages
      WHERE tenant_id = ${tenantId} AND (sender_id, contact_phone) IN (${pairs})
      GROUP BY sender_id, contact_phone`;
    const detailOf = new Map(
      details.map((d) => [`${d.sender_id}|${d.contact_phone}`, d]),
    );
    const messages = await db.message.findMany({
      where: { id: { in: page.map((r) => r.id) } },
    });
    const byId = new Map(messages.map((m) => [m.id, m]));

    const conversations = page.flatMap((r) => {
      const lastMessage = byId.get(r.id);
      if (!lastMessage) return [];
      const detail = detailOf.get(`${r.sender_id}|${r.contact_phone}`);

      return [
        {
          senderId: r.sender_id,
          contactPhone: r.contact_phone,
          contactName: detail?.contact_name ?? null,
          lastMessage,
          window: serviceWindow(detail?.last_inbound_at),
        },
      ];
    });
    const last = page.at(-1);

    return {
      conversations,
      nextBefore:
        rows.length > query.limit && last
          ? last.created_at.toISOString()
          : null,
    };
  }

  // Whether free text can be sent to the contact from the sender: the
  // customer wrote within the last 24 hours.
  async window(
    tenantId: string,
    senderId: string,
    contactPhone: string,
  ): Promise<{ open: boolean; expiresAt: Date | null }> {
    const last = await database(this.prisma).message.findFirst({
      where: { tenantId, senderId, contactPhone, direction: 'in' },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });

    return serviceWindow(last?.createdAt);
  }

  // A delivery status from Meta, for one of the service's messages. Applied
  // only when it moves the message forward; the event is queued first, so a
  // failure in between is retried rather than lost.
  async applyStatus(update: StatusUpdate): Promise<void> {
    const db = database(this.prisma);
    const message = await db.message.findUnique({
      where: { waMessageId: update.waMessageId },
    });
    if (!message || message.direction !== 'out') return;
    const current = message.status as OutboundStatus;
    if (!advances(current, update.status)) return;
    await this.events.emit({
      id: eventId('message.status', message.id, update.status),
      type: 'message.status',
      tenantId: message.tenantId,
      occurredAt: update.at.toISOString(),
      data: {
        messageId: message.id,
        status: update.status,
        error: update.error ?? null,
        metadata: message.metadata,
      },
    });
    await db.message.updateMany({
      where: { id: message.id, status: current },
      data: {
        status: update.status,
        [statusTimestampField(update.status)]: update.at,
        ...(update.error ? { error: update.error } : {}),
      },
    });
  }

  private byKey(tenantId: string, idempotencyKey: string) {
    return database(this.prisma).message.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  private async requeued(
    message: Message,
  ): Promise<{ message: Message; created: false }> {
    if (message.status === 'queued') await this.enqueue([message]);

    return { message, created: false };
  }

  private async enqueue(messages: Message[]): Promise<void> {
    await this.queues.addBulk(
      'outbound',
      messages.map((m) => ({
        name: 'send',
        data: { messageId: m.id },
        opts: { jobId: m.id },
      })),
    );
  }

  // The tenant's template, approved, on the sender's WABA.
  private async sendableTemplate(
    tenantId: string,
    templateId: string,
    sender: Sender,
  ): Promise<Template> {
    const template = await database(this.prisma).template.findFirst({
      where: { id: templateId, tenantId },
    });
    if (!template) throw new NotFoundException('template not found');
    if (template.status !== 'approved') {
      throw new ConflictException(`the template is ${template.status}`);
    }
    if (template.wabaId !== sender.wabaId) {
      throw new ConflictException(
        "the template belongs to another WABA than the sender's",
      );
    }

    return template;
  }
}

function checkValues(
  template: Template,
  values: { variables: string[]; buttonPayloads: string[] },
): void {
  const expected = variableCount(template.body);
  if (values.variables.length !== expected) {
    throw new BadRequestException(
      `the template has ${expected} variables, got ${values.variables.length}`,
    );
  }
  if (values.buttonPayloads.length > template.buttons.length) {
    throw new BadRequestException(
      `the template has ${template.buttons.length} buttons, got ${values.buttonPayloads.length} payloads`,
    );
  }
}

function cursorOf(m: Message): Cursor {
  return { createdAt: m.createdAt, id: m.id };
}
