import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { PRISMA } from '../src/database/database.module.js';
import type { ServiceEvent } from '../src/events/event.js';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import { MaintenanceProcessor } from '../src/messages/maintenance.processor.js';
import { QUEUES } from '../src/queues/queues.module.js';
import type { Queues } from '../src/queues/queues.js';
import { start, TEST_DATABASE_URL, TEST_REDIS_URL, withDeps } from './app.js';
import {
  eventually,
  metaSignature,
  startEventsReceiver,
  startFakeGraph,
} from './fakes.js';

const API_KEY = 'test-api-key';
const APP_SECRET = 'test-app-secret';
const VERIFY_TOKEN = 'test-verify-token';
const EVENTS_SECRET = 'test-events-secret';
const auth = { Authorization: `Bearer ${API_KEY}` };

describe('without Postgres and Redis', () => {
  let app: INestApplication<App>;
  afterEach(async () => {
    await app.close();
  });

  it('answers 503 on the API until API_KEY is set', async () => {
    app = await start({});
    await request(app.getHttpServer())
      .get('/tenants/org1/senders')
      .set(auth)
      .expect(503);
  });

  it('needs the bearer key', async () => {
    app = await start({ API_KEY });
    const http = request(app.getHttpServer());
    await http.get('/tenants/org1/senders').expect(401);
    await http
      .get('/tenants/org1/senders')
      .set({ Authorization: 'Bearer wrong' })
      .expect(401);
    // Past the guard, Postgres isn't configured.
    await http.get('/tenants/org1/senders').set(auth).expect(503);
  });

  it("answers Meta's handshake with the verify token only", async () => {
    app = await start({ WHATSAPP_VERIFY_TOKEN: VERIFY_TOKEN });
    const http = request(app.getHttpServer());
    const res = await http
      .get('/webhooks/whatsapp')
      .query({
        'hub.mode': 'subscribe',
        'hub.verify_token': VERIFY_TOKEN,
        'hub.challenge': '12345',
      })
      .expect(200);
    expect(res.text).toBe('12345');
    await http
      .get('/webhooks/whatsapp')
      .query({
        'hub.mode': 'subscribe',
        'hub.verify_token': 'wrong',
        'hub.challenge': '12345',
      })
      .expect(403);
  });

  it('refuses a webhook POST without a valid signature', async () => {
    app = await start({ WHATSAPP_APP_SECRET: APP_SECRET });
    const body = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [],
    });
    const http = request(app.getHttpServer());
    await http
      .post('/webhooks/whatsapp')
      .set('Content-Type', 'application/json')
      .send(body)
      .expect(401);
    await http
      .post('/webhooks/whatsapp')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', metaSignature(body, 'other'))
      .send(body)
      .expect(401);
    // Signed, but there's no Redis to queue it in.
    await http
      .post('/webhooks/whatsapp')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', metaSignature(body, APP_SECRET))
      .send(body)
      .expect(503);
  });

  it('validates requests before anything else', async () => {
    app = await start({ API_KEY });
    const res = await request(app.getHttpServer())
      .post('/tenants/org1/messages')
      .set(auth)
      .send({ senderId: 's1', to: '12' })
      .expect(400);
    expect(res.body.message).toBe('invalid request');
  });
});

withDeps('with Postgres, Redis, a fake Meta and a fake receiver', () => {
  let app: INestApplication<App>;
  let prisma: PrismaClient;
  let graph: Awaited<ReturnType<typeof startFakeGraph>>;
  let receiver: Awaited<ReturnType<typeof startEventsReceiver>>;
  const http = () => request(app.getHttpServer());

  // A webhook POST as Meta sends it: signed with the app secret.
  async function webhook(changes: { field: string; value: object }[]) {
    const body = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{ id: 'waba1', changes }],
    });
    await http()
      .post('/webhooks/whatsapp')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', metaSignature(body, APP_SECRET))
      .send(body)
      .expect(200);
  }

  const inbound = (message: object) =>
    webhook([
      {
        field: 'messages',
        value: {
          messaging_product: 'whatsapp',
          metadata: {
            display_phone_number: '5491100000000',
            phone_number_id: '111',
          },
          contacts: [{ wa_id: '5491122223333', profile: { name: 'Ana' } }],
          messages: [message],
        },
      },
    ]);

  const eventsOf = <T extends ServiceEvent['type']>(type: T) =>
    receiver.events.filter(
      (e): e is Extract<ServiceEvent, { type: T }> => e.type === type,
    );

  beforeAll(async () => {
    graph = await startFakeGraph();
    receiver = await startEventsReceiver(EVENTS_SECRET);
    app = await start({
      DATABASE_URL: TEST_DATABASE_URL ?? '',
      REDIS_URL: TEST_REDIS_URL ?? '',
      API_KEY,
      EVENTS_URL: receiver.url,
      EVENTS_SECRET,
      WHATSAPP_ACCESS_TOKEN: 'test-token',
      WHATSAPP_APP_SECRET: APP_SECRET,
      WHATSAPP_VERIFY_TOKEN: VERIFY_TOKEN,
      META_GRAPH_URL: graph.url,
    });
    prisma = app.get<PrismaClient>(PRISMA);
    const queues = app.get<Queues>(QUEUES);
    await Promise.all(
      Object.values(queues).map((q) => q.obliterate({ force: true })),
    );
    await prisma.message.deleteMany();
    await prisma.template.deleteMany();
    await prisma.sender.deleteMany();
  });
  afterAll(async () => {
    await app?.close();
    await graph?.close();
    await receiver?.close();
  });

  let templateId: string;

  it('registers a sender', async () => {
    const sender = {
      phoneNumberId: '111',
      wabaId: '222',
      displayPhone: '+54 9 11 0000-0000',
    };
    const res = await http()
      .put('/tenants/org1/senders/s1')
      .set(auth)
      .send(sender)
      .expect(201);
    expect(res.body).toMatchObject({ id: 's1', ...sender, label: '' });
    await http()
      .put('/tenants/org1/senders/s1')
      .set(auth)
      .send({ ...sender, label: 'Club Norte' })
      .expect(200);
    // Another tenant can't take the id or the number.
    await http()
      .put('/tenants/org2/senders/s1')
      .set(auth)
      .send(sender)
      .expect(409);
    await http()
      .put('/tenants/org2/senders/s2')
      .set(auth)
      .send(sender)
      .expect(409);
    const list = await http()
      .get('/tenants/org1/senders')
      .set(auth)
      .expect(200);
    expect(list.body.senders).toHaveLength(1);
    await http()
      .get('/tenants/org2/senders')
      .set(auth)
      .expect(200, { senders: [] });
  });

  it('submits a template, and takes Meta’s review from the webhook', async () => {
    const res = await http()
      .post('/tenants/org1/templates')
      .set(auth)
      .send({
        wabaId: '222',
        name: 'reservation_reminder',
        language: 'es',
        category: 'utility',
        body: 'Hola {{1}}, tu reserva es {{2}}.',
        examples: ['Ana', 'mañana a las 18'],
        buttons: ['Confirmar', 'Cancelar'],
      })
      .expect(201);
    expect(res.body.status).toBe('pending');
    templateId = res.body.id as string;

    const submitted = await eventually(() =>
      prisma.template.findFirst({
        where: { id: templateId, metaId: { not: null } },
      }),
    );
    const create = graph.calls.find((c) => c.path === '/222/message_templates');
    expect(create?.body).toMatchObject({
      name: 'reservation_reminder',
      category: 'UTILITY',
    });

    // Sending with it before approval is refused.
    await http()
      .post('/tenants/org1/messages')
      .set(auth)
      .send({
        senderId: 's1',
        to: '5491122223333',
        template: { id: templateId, variables: ['a', 'b'] },
      })
      .expect(409);

    await webhook([
      {
        field: 'message_template_status_update',
        value: {
          event: 'APPROVED',
          message_template_id: Number(submitted.metaId),
          reason: 'NONE',
        },
      },
    ]);
    await eventually(() =>
      prisma.template.findFirst({
        where: { id: templateId, status: 'approved' },
      }),
    );
    const event = await eventually(() =>
      eventsOf('template.status').find((e) => e.data.status === 'approved'),
    );
    expect(event).toMatchObject({
      tenantId: 'org1',
      data: { templateId, category: 'utility', rejectionReason: null },
    });
    // Twice the same review changes nothing and tells nothing new.
    await webhook([
      {
        field: 'message_template_status_update',
        value: {
          event: 'APPROVED',
          message_template_id: Number(submitted.metaId),
        },
      },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(eventsOf('template.status')).toHaveLength(1);
  });

  let messageId: string;

  it('sends a template once per idempotency key', async () => {
    const body = {
      senderId: 's1',
      to: '+54 9 11 2222-3333',
      template: {
        id: templateId,
        variables: ['Ana', 'mañana a las 18'],
        buttonPayloads: ['confirm.r1', 'cancel.r1'],
      },
      metadata: { clubId: 'k1', customerId: 'c1', reservationId: 'r1' },
      idempotencyKey: 'reminder.r1',
    };
    const res = await http()
      .post('/tenants/org1/messages')
      .set(auth)
      .send(body)
      .expect(201);
    expect(res.body).toMatchObject({
      direction: 'out',
      contactPhone: '5491122223333',
      kind: 'template',
      body: 'Hola Ana, tu reserva es mañana a las 18.',
      status: 'queued',
    });
    messageId = res.body.id as string;
    const again = await http()
      .post('/tenants/org1/messages')
      .set(auth)
      .send(body)
      .expect(200);
    expect(again.body.id).toBe(messageId);

    await eventually(() =>
      prisma.message.findFirst({ where: { id: messageId, status: 'sent' } }),
    );
    expect(graph.sends()).toHaveLength(1);
    expect(graph.sends()[0]).toMatchObject({
      path: '/111/messages',
      body: {
        to: '5491122223333',
        type: 'template',
        template: { name: 'reservation_reminder', language: { code: 'es' } },
      },
    });
    const event = await eventually(() =>
      eventsOf('message.status').find((e) => e.data.messageId === messageId),
    );
    expect(event.data).toMatchObject({
      status: 'sent',
      metadata: body.metadata,
    });
  });

  it('moves a message along the statuses Meta reports, never back', async () => {
    const message = await prisma.message.findUniqueOrThrow({
      where: { id: messageId },
    });
    const statuses = (status: string, timestamp: string) =>
      webhook([
        {
          field: 'messages',
          value: {
            metadata: { phone_number_id: '111' },
            statuses: [
              {
                id: message.externalId,
                status,
                timestamp,
                recipient_id: '5491122223333',
              },
            ],
          },
        },
      ]);
    await statuses('read', '1797400100');
    await eventually(() =>
      prisma.message.findFirst({ where: { id: messageId, status: 'read' } }),
    );
    await statuses('delivered', '1797400050');
    await new Promise((resolve) => setTimeout(resolve, 300));
    const after = await prisma.message.findUniqueOrThrow({
      where: { id: messageId },
    });
    expect(after.status).toBe('read');
    expect(after.readAt).toEqual(new Date(1797400100 * 1000));
  });

  it('stores what the customer writes and tells the client, with what it answers', async () => {
    const sent = await prisma.message.findUniqueOrThrow({
      where: { id: messageId },
    });
    await inbound({
      from: '5491122223333',
      id: 'wamid.in.1',
      timestamp: String(Math.floor(Date.now() / 1000)),
      type: 'button',
      button: { payload: 'confirm.r1', text: 'Confirmar' },
      context: { from: '5491100000000', id: sent.externalId },
    });
    const event = await eventually(() => eventsOf('message.received')[0]);
    expect(event).toMatchObject({
      tenantId: 'org1',
      data: {
        message: {
          direction: 'in',
          kind: 'button_reply',
          body: 'Confirmar',
          buttonPayload: 'confirm.r1',
          contactName: 'Ana',
          status: 'received',
        },
        replyTo: { messageId, metadata: { reservationId: 'r1' } },
      },
    });
    // Meta delivering it again stores and tells nothing new.
    await inbound({
      from: '5491122223333',
      id: 'wamid.in.1',
      timestamp: String(Math.floor(Date.now() / 1000)),
      type: 'button',
      button: { payload: 'confirm.r1', text: 'Confirmar' },
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(
      await prisma.message.count({ where: { externalId: 'wamid.in.1' } }),
    ).toBe(1);
    expect(eventsOf('message.received')).toHaveLength(1);
    expect(receiver.rejected()).toBe(0);
  });

  it('sends text only inside the 24-hour window', async () => {
    const window = await http()
      .get('/tenants/org1/contacts/5491122223333/window')
      .query({ senderId: 's1' })
      .set(auth)
      .expect(200);
    expect(window.body.open).toBe(true);
    const res = await http()
      .post('/tenants/org1/messages')
      .set(auth)
      .send({ senderId: 's1', to: '5491122223333', text: '¡Gracias, Ana!' })
      .expect(201);
    await eventually(() =>
      prisma.message.findFirst({ where: { id: res.body.id, status: 'sent' } }),
    );
    expect(graph.sends().at(-1)?.body).toMatchObject({
      type: 'text',
      text: { body: '¡Gracias, Ana!' },
    });

    await http()
      .post('/tenants/org1/messages')
      .set(auth)
      .send({ senderId: 's1', to: '5491199998888', text: 'hola' })
      .expect(409);
  });

  it('fails a message at once when Meta refuses it for good', async () => {
    graph.failNext(/^\/111\/messages$/, 400, {
      error: { message: 'Message undeliverable', code: 131026 },
    });
    const sendsBefore = graph.sends().length;
    const res = await http()
      .post('/tenants/org1/messages')
      .set(auth)
      .send({
        senderId: 's1',
        to: '5491177776666',
        template: { id: templateId, variables: ['x', 'y'] },
      })
      .expect(201);
    const failed = await eventually(() =>
      prisma.message.findFirst({
        where: { id: res.body.id, status: 'failed' },
      }),
    );
    expect(failed.error).toBe('Message undeliverable');
    expect(graph.sends().length).toBe(sendsBefore + 1);
    const event = await eventually(() =>
      eventsOf('message.status').find((e) => e.data.messageId === res.body.id),
    );
    expect(event.data).toMatchObject({
      status: 'failed',
      error: 'Message undeliverable',
    });
  });

  it('retries a message when Meta is throttling', async () => {
    graph.failNext(/^\/111\/messages$/, 400, {
      error: { message: 'Throughput reached', code: 130429 },
    });
    const res = await http()
      .post('/tenants/org1/messages')
      .set(auth)
      .send({
        senderId: 's1',
        to: '5491155554444',
        template: { id: templateId, variables: ['x', 'y'] },
      })
      .expect(201);
    await eventually(() =>
      prisma.message.findFirst({ where: { id: res.body.id, status: 'sent' } }),
    );
  });

  it('sends a broadcast, once per recipient key', async () => {
    const batch = {
      senderId: 's1',
      templateId,
      recipients: [
        {
          to: '5491100000011',
          variables: ['a', 'b'],
          metadata: { campaignId: 'cp1' },
          idempotencyKey: 'cp1.1',
        },
        {
          to: '5491100000012',
          variables: ['c', 'd'],
          metadata: { campaignId: 'cp1' },
          idempotencyKey: 'cp1.2',
        },
      ],
    };
    const res = await http()
      .post('/tenants/org1/messages/batch')
      .set(auth)
      .send(batch)
      .expect(200);
    expect(
      res.body.messages.map((m: { contactPhone: string }) => m.contactPhone),
    ).toEqual(['5491100000011', '5491100000012']);
    const again = await http()
      .post('/tenants/org1/messages/batch')
      .set(auth)
      .send(batch)
      .expect(200);
    expect(again.body.messages.map((m: { id: string }) => m.id)).toEqual(
      res.body.messages.map((m: { id: string }) => m.id),
    );
    await eventually(
      async () =>
        (await prisma.message.count({
          where: {
            metadata: { path: ['campaignId'], equals: 'cp1' },
            status: 'sent',
          },
        })) === 2,
    );
  });

  it('lists the log by metadata, newest first, in pages', async () => {
    const first = await http()
      .get('/tenants/org1/messages')
      .query({ 'metadata.campaignId': 'cp1', limit: 1 })
      .set(auth)
      .expect(200);
    expect(first.body.messages).toHaveLength(1);
    const second = await http()
      .get('/tenants/org1/messages')
      .query({
        'metadata.campaignId': 'cp1',
        limit: 1,
        cursor: first.body.nextCursor,
      })
      .set(auth)
      .expect(200);
    // A batch is saved in one statement, so its messages share a time and
    // the id breaks the tie: the pages hold both, once each.
    expect(
      [first, second]
        .map((page) => page.body.messages[0].contactPhone)
        .sort((a: string, b: string) => a.localeCompare(b)),
    ).toEqual(['5491100000011', '5491100000012']);
    expect(second.body.nextCursor).toBeNull();

    const customer = await http()
      .get('/tenants/org1/conversations/s1/5491122223333/messages')
      .set(auth)
      .expect(200);
    // Sorted: Meta dates an inbound message in whole seconds, so the reply
    // can sort before the reminder sent in the same second.
    expect(
      customer.body.messages
        .map((m: { direction: string }) => m.direction)
        .sort((a: string, b: string) => a.localeCompare(b)),
    ).toEqual(['in', 'out', 'out']);
    await http()
      .get('/tenants/org2/messages')
      .set(auth)
      .expect(200, { messages: [], nextCursor: null });
  });

  it('counts different contacts per day in the time zone asked for', async () => {
    const message = (
      contactId: string,
      createdAt: string,
      direction: 'in' | 'out' = 'in',
    ) => ({
      tenantId: 'org1',
      senderId: 's1',
      direction,
      contactId,
      kind: 'text' as const,
      body: 'daily',
      status: direction === 'in' ? ('received' as const) : ('sent' as const),
      createdAt: new Date(createdAt),
    });
    const [ana, beto, caro] = [
      '5491100000077',
      '5491100000078',
      '5491100000079',
    ];
    // Buenos Aires is UTC-3: its days start at 03:00 UTC.
    await prisma.message.createMany({
      data: [
        message(caro, '2026-03-02T02:59:59Z'),
        message(ana, '2026-03-02T03:00:00Z'),
        message(ana, '2026-03-02T15:00:00Z'),
        message(beto, '2026-03-03T02:59:59Z'),
        message(caro, '2026-03-03T12:00:00Z', 'out'),
        message(ana, '2026-03-05T02:59:59Z'),
        message(caro, '2026-03-05T03:00:00Z'),
      ],
    });
    const daily = (tenantId: string, query: object = {}) =>
      http()
        .get(`/tenants/${tenantId}/contacts/daily`)
        .query({
          from: '2026-03-02',
          to: '2026-03-04',
          timeZone: 'America/Argentina/Buenos_Aires',
          ...query,
        })
        .set(auth);
    // Ana wrote on two days: once in the total.
    await daily('org1', { direction: 'in' }).expect(200, {
      total: 2,
      days: [
        { date: '2026-03-02', count: 2 },
        { date: '2026-03-04', count: 1 },
      ],
    });
    await daily('org1').expect(200, {
      total: 3,
      days: [
        { date: '2026-03-02', count: 2 },
        { date: '2026-03-03', count: 1 },
        { date: '2026-03-04', count: 1 },
      ],
    });
    await daily('org2').expect(200, { total: 0, days: [] });
    await daily('org1', { timeZone: 'nope' }).expect(400);
    await prisma.message.deleteMany({ where: { body: 'daily' } });
  });

  it('lists conversations with their window', async () => {
    const res = await http()
      .get('/tenants/org1/conversations')
      .set(auth)
      .expect(200);
    const ana = res.body.conversations.find(
      (c: { contactId: string }) => c.contactId === '5491122223333',
    );
    expect(ana).toMatchObject({
      senderId: 's1',
      channel: 'whatsapp',
      contactName: 'Ana',
      lastMessage: { body: '¡Gracias, Ana!' },
      window: { open: true },
    });
    expect(res.body.conversations.length).toBeGreaterThanOrEqual(4);
  });

  it('drops messages for numbers it does not know', async () => {
    await webhook([
      {
        field: 'messages',
        value: {
          metadata: { phone_number_id: '999' },
          messages: [
            {
              from: '1',
              id: 'wamid.unknown',
              timestamp: '1',
              type: 'text',
              text: { body: 'x' },
            },
          ],
        },
      },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(
      await prisma.message.count({ where: { externalId: 'wamid.unknown' } }),
    ).toBe(0);
  });

  it('edits and deletes a template in Meta too', async () => {
    const metaId = (
      await prisma.template.findUniqueOrThrow({ where: { id: templateId } })
    ).metaId;
    await http()
      .put(`/tenants/org1/templates/${templateId}`)
      .set(auth)
      .send({ category: 'marketing', body: 'x' })
      .expect(409);
    const edited = await http()
      .put(`/tenants/org1/templates/${templateId}`)
      .set(auth)
      .send({
        category: 'utility',
        body: 'Hola {{1}}, ¿venís {{2}}?',
        examples: ['Ana', 'mañana'],
        buttons: ['Sí', 'No'],
      })
      .expect(200);
    expect(edited.body.status).toBe('pending');
    await eventually(() =>
      graph.calls.find((c) => c.method === 'POST' && c.path === `/${metaId}`),
    );

    await http()
      .delete(`/tenants/org1/templates/${templateId}`)
      .set(auth)
      .expect(204);
    await eventually(() => graph.calls.find((c) => c.method === 'DELETE'));
    await http()
      .get(`/tenants/org1/templates/${templateId}`)
      .set(auth)
      .expect(404);
    // Its messages keep their text.
    const message = await prisma.message.findUniqueOrThrow({
      where: { id: messageId },
    });
    expect(message.templateId).toBeNull();
    expect(message.body).toBe('Hola Ana, tu reserva es mañana a las 18.');
  });

  it('deletes messages past retention', async () => {
    await prisma.message.create({
      data: {
        tenantId: 'org1',
        senderId: 's1',
        direction: 'in',
        contactId: '5491100000099',
        kind: 'text',
        body: 'old',
        status: 'received',
        createdAt: new Date(Date.now() - 400 * 24 * 60 * 60 * 1000),
      },
    });
    await app
      .get(MaintenanceProcessor)
      .process({ data: { action: 'retention' } } as never);
    expect(await prisma.message.count({ where: { body: 'old' } })).toBe(0);
    expect(await prisma.message.count()).toBeGreaterThan(0);
  });
});
