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
import { TokenVault } from '../telegram/token-vault.service.js';
import type { StatusUpdate } from '../webhook/webhook.js';
import {
  advances,
  CONTACT_FORMAT,
  contactIdFor,
  type Cursor,
  encodeCursor,
  type OutboundStatus,
  serviceWindow,
  statusTimestampField,
} from './message.js';
import type {
  BatchInput,
  ConversationsQuery,
  DailyQuery,
  ListQuery,
  SendInput,
} from './message.dto.js';

export interface DailyContacts {
  // Different contacts in the whole range. Not the days' sum: one who wrote
  // on two days is in both.
  total: number;
  // date is "YYYY-MM-DD", in the time zone asked for.
  days: { date: string; count: number }[];
}

export interface Conversation {
  senderId: string;
  channel: Message['channel'];
  contactId: string;
  contactName: string | null;
  lastMessage: Message;
  window: { open: boolean; expiresAt: Date | null };
}

const ALWAYS_OPEN = { open: true, expiresAt: null };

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
    private readonly vault: TokenVault,
  ) {}

  // Saves the message queued and adds its job. With a key already used, the
  // first message is returned instead (created: false), and its job added
  // again in case the first request failed before adding it: the job's id is
  // the message's, so it's never sent twice.
  async send(
    tenantId: string,
    input: SendInput,
  ): Promise<{ message: Message; created: boolean }> {
    const db = database(this.prisma);
    const sender = await this.senders.get(tenantId, input.senderId);
    this.assertChannelConfigured(sender);
    const contactId = this.contactId(sender, input.to);
    if (input.idempotencyKey) {
      const existing = await this.byKey(tenantId, input.idempotencyKey);
      if (existing) return this.requeued(existing);
    }

    let data: Pick<
      Prisma.MessageUncheckedCreateInput,
      | 'kind'
      | 'body'
      | 'templateId'
      | 'variables'
      | 'buttonPayloads'
      | 'buttons'
    >;
    if (sender.channel === 'telegram') {
      if (input.template) {
        throw new BadRequestException(
          'Telegram has no templates: send the text, with buttons if needed',
        );
      }
      data = {
        kind: 'text',
        body: requiredText(input.text),
        buttons: input.requestContact
          ? [{ label: input.requestContact, requestContact: true }]
          : input.buttons,
      };
    } else if (input.requestContact) {
      throw new BadRequestException("requestContact is Telegram's");
    } else if (input.template) {
      if (input.buttons.length > 0) {
        throw new BadRequestException(
          "buttons are Telegram's: on WhatsApp, use a template's quick replies",
        );
      }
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
      };
    } else {
      if (input.buttons.length > 0) {
        throw new BadRequestException(
          "buttons are Telegram's: on WhatsApp, use a template's quick replies",
        );
      }
      const window = await this.window(tenantId, sender.id, contactId);
      if (!window.open) {
        throw new ConflictException(
          'the 24-hour window is closed: only templates can be sent',
        );
      }
      data = { kind: 'text', body: requiredText(input.text) };
    }

    let message: Message;
    try {
      message = await db.message.create({
        data: {
          ...data,
          tenantId,
          senderId: sender.id,
          channel: sender.channel,
          direction: 'out',
          contactId,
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
    const db = database(this.prisma);
    const sender = await this.senders.get(tenantId, input.senderId);
    this.assertChannelConfigured(sender);
    const recipients = input.recipients.map((r) => ({
      ...r,
      contactId: this.contactId(sender, r.to),
    }));

    let rows: Prisma.MessageCreateManyInput[];
    if (sender.channel === 'telegram') {
      if (input.templateId) {
        throw new BadRequestException(
          "Telegram has no templates: give each recipient's text",
        );
      }
      rows = recipients.map((r) => {
        if (!r.text) {
          throw new BadRequestException('every recipient needs a text');
        }

        return {
          ...common(r),
          kind: 'text' as const,
          body: r.text,
          buttons: r.buttons,
        };
      });
    } else {
      if (!input.templateId) {
        throw new BadRequestException('a WhatsApp broadcast needs a template');
      }
      if (recipients.some((r) => r.text || r.buttons.length > 0)) {
        throw new BadRequestException(
          'a WhatsApp broadcast sends its template: no text or buttons',
        );
      }
      const template = await this.sendableTemplate(
        tenantId,
        input.templateId,
        sender,
      );
      recipients.forEach((r) => checkValues(template, r));
      rows = recipients.map((r) => ({
        ...common(r),
        kind: 'template' as const,
        templateId: template.id,
        body: renderBody(template.body, r.variables),
        variables: r.variables,
        buttonPayloads: r.buttonPayloads,
      }));
    }
    function common(r: (typeof recipients)[number]) {
      return {
        tenantId,
        senderId: sender.id,
        channel: sender.channel,
        direction: 'out' as const,
        contactId: r.contactId,
        status: 'queued' as const,
        metadata: r.metadata,
        idempotencyKey: r.idempotencyKey,
      };
    }

    await db.message.createMany({ data: rows, skipDuplicates: true });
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
    query: ListQuery,
  ): Promise<{ messages: Message[]; nextCursor: string | null }> {
    const db = database(this.prisma);
    const conditions = [Prisma.sql`tenant_id = ${tenantId}`];
    if (query.senderId) {
      conditions.push(Prisma.sql`sender_id = ${query.senderId}`);
    }
    if (query.contacts.length > 0) {
      const pairs = Prisma.join(
        query.contacts.map(
          (c) => Prisma.sql`(${c.channel}::channel, ${c.contactId})`,
        ),
      );
      conditions.push(Prisma.sql`(channel, contact_id) IN (${pairs})`);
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

  // How many different contacts have messages in the range and on each of its
  // calendar days, oldest first. Days without any are left out. A contact is
  // one person on one channel, whichever sender they talk to.
  async dailyContacts(
    tenantId: string,
    query: DailyQuery,
  ): Promise<DailyContacts> {
    const db = database(this.prisma);
    const { from, to, timeZone } = query;
    const direction = query.direction
      ? Prisma.sql`AND direction = ${query.direction}::direction`
      : Prisma.empty;
    // The empty grouping set is the whole range: its date is null.
    const rows = await db.$queryRaw<{ date: string | null; count: number }[]>`
      SELECT date, count(DISTINCT (channel, contact_id))::int AS count
      FROM (
        SELECT (created_at AT TIME ZONE ${timeZone})::date::text AS date,
          channel, contact_id
        FROM messages
        WHERE tenant_id = ${tenantId} ${direction}
          AND created_at >= ${from}::text::timestamp AT TIME ZONE ${timeZone}
          AND created_at <
            (${to}::text::timestamp + interval '1 day') AT TIME ZONE ${timeZone}
      ) m
      GROUP BY GROUPING SETS ((date), ())
      ORDER BY date`;

    return {
      total: rows.find((r) => r.date === null)?.count ?? 0,
      days: rows.flatMap(({ date, count }) =>
        date === null ? [] : [{ date, count }],
      ),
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
        contact_id: string;
        created_at: Date;
      }[]
    >`
      SELECT id, sender_id, contact_id, created_at FROM (
        SELECT DISTINCT ON (sender_id, contact_id)
          id, sender_id, contact_id, created_at
        FROM messages
        WHERE tenant_id = ${tenantId} ${senderFilter}
        ORDER BY sender_id, contact_id, created_at DESC, id DESC
      ) latest
      ${beforeFilter}
      ORDER BY created_at DESC, id DESC
      LIMIT ${query.limit + 1}`;
    const page = rows.slice(0, query.limit);
    if (page.length === 0) return { conversations: [], nextBefore: null };

    const pairs = Prisma.join(
      page.map((r) => Prisma.sql`(${r.sender_id}, ${r.contact_id})`),
    );
    const details = await db.$queryRaw<
      {
        sender_id: string;
        contact_id: string;
        last_inbound_at: Date | null;
        contact_name: string | null;
      }[]
    >`
      SELECT sender_id, contact_id,
        max(created_at) FILTER (WHERE direction = 'in') AS last_inbound_at,
        (array_agg(contact_name ORDER BY created_at DESC)
          FILTER (WHERE contact_name IS NOT NULL))[1] AS contact_name
      FROM messages
      WHERE tenant_id = ${tenantId} AND (sender_id, contact_id) IN (${pairs})
      GROUP BY sender_id, contact_id`;
    const detailOf = new Map(
      details.map((d) => [`${d.sender_id}|${d.contact_id}`, d]),
    );
    const messages = await db.message.findMany({
      where: { id: { in: page.map((r) => r.id) } },
    });
    const byId = new Map(messages.map((m) => [m.id, m]));

    const conversations = page.flatMap((r) => {
      const lastMessage = byId.get(r.id);
      if (!lastMessage) return [];
      const detail = detailOf.get(`${r.sender_id}|${r.contact_id}`);

      return [
        {
          senderId: r.sender_id,
          channel: lastMessage.channel,
          contactId: r.contact_id,
          contactName: detail?.contact_name ?? null,
          lastMessage,
          window:
            lastMessage.channel === 'telegram'
              ? ALWAYS_OPEN
              : serviceWindow(detail?.last_inbound_at),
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

  // Whether free text can be sent to the contact from the sender: on
  // WhatsApp, the customer wrote within the last 24 hours; on Telegram,
  // always.
  async window(
    tenantId: string,
    senderId: string,
    contactId: string,
  ): Promise<{ open: boolean; expiresAt: Date | null }> {
    const sender = await this.senders.get(tenantId, senderId);
    if (sender.channel === 'telegram') return ALWAYS_OPEN;
    const last = await database(this.prisma).message.findFirst({
      where: {
        tenantId,
        senderId,
        contactId: this.contactId(sender, contactId),
        direction: 'in',
      },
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
      where: { externalId: update.externalId },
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

  // The contact as stored for the sender's channel, or a 400.
  contactId(sender: Sender, to: string): string {
    const id = contactIdFor(sender.channel, to);
    if (!id) throw new BadRequestException(CONTACT_FORMAT[sender.channel]);

    return id;
  }

  // 503 when the sender's channel can't send at all.
  private assertChannelConfigured(sender: Sender): void {
    if (sender.channel === 'telegram') this.vault.assertConfigured();
    else this.graph.assertConfigured();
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

// sendInput's refinement guarantees it without a template.
function requiredText(text: string | undefined): string {
  if (text === undefined) throw new BadRequestException('want text');

  return text;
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
