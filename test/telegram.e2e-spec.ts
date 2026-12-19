import { randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type { Redis } from 'ioredis';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { PRISMA } from '../src/database/database.module.js';
import type { ServiceEvent } from '../src/events/event.js';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import { QUEUES } from '../src/queues/queues.module.js';
import type { Queues } from '../src/queues/queues.js';
import { REDIS } from '../src/redis/redis.module.js';
import { start, TEST_DATABASE_URL, TEST_REDIS_URL, withDeps } from './app.js';
import { eventually, startEventsReceiver, startFakeTelegram } from './fakes.js';

const API_KEY = 'test-api-key';
const EVENTS_SECRET = 'test-events-secret';
const auth = { Authorization: `Bearer ${API_KEY}` };

const BOT = '7000001';
const SECRET_PART = 'fake-bot-secret-for-tests-only-0000';
const TOKEN = `${BOT}:${SECRET_PART}`;
const UNKNOWN_TOKEN = `7000099:${SECRET_PART}`;
const chat = { id: 42, type: 'private' };
const from = { id: 42, first_name: 'Ana' };

withDeps('Telegram, with a fake Bot API and a fake receiver', () => {
  let app: INestApplication<App>;
  let prisma: PrismaClient;
  let telegram: Awaited<ReturnType<typeof startFakeTelegram>>;
  let receiver: Awaited<ReturnType<typeof startEventsReceiver>>;
  const http = () => request(app.getHttpServer());

  const received = () =>
    receiver.events.filter(
      (e): e is Extract<ServiceEvent, { type: 'message.received' }> =>
        e.type === 'message.received',
    );

  beforeAll(async () => {
    telegram = await startFakeTelegram({ [BOT]: 'padel_bot' });
    receiver = await startEventsReceiver(EVENTS_SECRET);
    app = await start({
      DATABASE_URL: TEST_DATABASE_URL ?? '',
      REDIS_URL: TEST_REDIS_URL ?? '',
      API_KEY,
      EVENTS_URL: receiver.url,
      EVENTS_SECRET,
      SENDER_TOKEN_KEY: randomBytes(32).toString('base64'),
      TELEGRAM_API_URL: telegram.url,
      TELEGRAM_POLL_TIMEOUT: '1s',
    });
    prisma = app.get<PrismaClient>(PRISMA);
    const queues = app.get<Queues>(QUEUES);
    await Promise.all(
      Object.values(queues).map((q) => q.obliterate({ force: true })),
    );
    // A lock left by a killed run would hold the bot for 30 s.
    await app.get<Redis>(REDIS).del('telegram:poll:tg1');
    await prisma.message.deleteMany();
    await prisma.template.deleteMany();
    await prisma.sender.deleteMany();
  });
  // Leaves no bot behind: the next run's app would start polling it before
  // its beforeAll deletes it.
  afterAll(async () => {
    await prisma?.message.deleteMany();
    await prisma?.sender.deleteMany();
    await app?.close();
    await telegram?.close();
    await receiver?.close();
  });

  it('registers a bot, keeping its token encrypted', async () => {
    const res = await http()
      .put('/tenants/org1/senders/tg1')
      .set(auth)
      .send({ channel: 'telegram', botToken: TOKEN, label: 'Bot' })
      .expect(201);
    expect(res.body).toMatchObject({
      id: 'tg1',
      channel: 'telegram',
      botUsername: 'padel_bot',
      phoneNumberId: null,
      label: 'Bot',
    });
    expect(JSON.stringify(res.body)).not.toContain(SECRET_PART);
    const row = await prisma.sender.findUniqueOrThrow({ where: { id: 'tg1' } });
    expect(row.botId).toBe(BOT);
    expect(row.botToken).not.toContain(SECRET_PART);
    expect(telegram.callsOf('deleteWebhook')).toHaveLength(1);

    // The same bot under another sender, a token Telegram refuses, and a
    // switch of channel.
    await http()
      .put('/tenants/org1/senders/tg2')
      .set(auth)
      .send({ channel: 'telegram', botToken: TOKEN })
      .expect(409);
    await http()
      .put('/tenants/org1/senders/tg1')
      .set(auth)
      .send({ channel: 'telegram', botToken: UNKNOWN_TOKEN })
      .expect(400);
    await http()
      .put('/tenants/org1/senders/tg1')
      .set(auth)
      .send({ phoneNumberId: '111', wabaId: '222', displayPhone: '+54 11' })
      .expect(409);
    const list = await http()
      .get('/tenants/org1/senders')
      .set(auth)
      .expect(200);
    expect(list.body.senders).toMatchObject([
      { id: 'tg1', channel: 'telegram' },
    ]);
  });

  it('polls what customers write, once each', async () => {
    telegram.push({
      message: {
        message_id: 1,
        date: 1_800_000_000,
        chat,
        from,
        text: '/start abc',
      },
    });
    telegram.push({
      message: {
        message_id: 2,
        date: 1_800_000_001,
        chat,
        from,
        contact: { phone_number: '+54 9 11 2222-3333', user_id: 42 },
      },
    });
    const last = telegram.push({
      message: {
        message_id: 3,
        date: 1_800_000_002,
        chat: { id: -100, type: 'group' },
        from,
        text: 'in a group',
      },
    });

    const events = await eventually(() => received().length >= 2 && received());
    expect(events.map((e) => e.data.message)).toMatchObject([
      {
        channel: 'telegram',
        contactId: '42',
        contactPhone: null,
        contactName: 'Ana',
        kind: 'text',
        body: '/start abc',
      },
      { channel: 'telegram', kind: 'contact', body: '5491122223333' },
    ]);
    // The offset moved past every update, the group's too, which wasn't
    // stored; the next polls don't bring them again.
    await eventually(async () => {
      const bot = await prisma.sender.findUniqueOrThrow({
        where: { id: 'tg1' },
      });

      return bot.updateOffset > BigInt(last);
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await prisma.message.count({ where: { direction: 'in' } })).toBe(2);
    expect(received()).toHaveLength(2);
  });

  it('sends text with buttons, and takes a press as the reply to it', async () => {
    const res = await http()
      .post('/tenants/org1/messages')
      .set(auth)
      .send({
        senderId: 'tg1',
        to: '42',
        text: '¿Venís mañana?',
        buttons: [
          { label: 'Sí', payload: 'yes:r1' },
          { label: 'No', payload: 'no:r1' },
        ],
        metadata: { reservationId: 'r1' },
      })
      .expect(201);
    expect(res.body).toMatchObject({
      channel: 'telegram',
      contactId: '42',
      kind: 'text',
      buttons: [
        { label: 'Sí', payload: 'yes:r1' },
        { label: 'No', payload: 'no:r1' },
      ],
    });
    const sent = await eventually(async () => {
      const m = await prisma.message.findUniqueOrThrow({
        where: { id: res.body.id as string },
      });

      return m.status === 'sent' && m;
    });
    const call = telegram.callsOf('sendMessage').at(-1)!;
    expect(call.token).toBe(TOKEN);
    expect(call.body).toMatchObject({
      chat_id: '42',
      text: '¿Venís mañana?',
      reply_markup: {
        inline_keyboard: [
          [{ text: 'Sí', callback_data: 'yes:r1' }],
          [{ text: 'No', callback_data: 'no:r1' }],
        ],
      },
    });
    const messageId = Number(sent.externalId?.split(':').at(-1));
    expect(sent.externalId).toBe(`tg:${BOT}:42:${messageId}`);

    telegram.push({
      callback_query: {
        id: 'q1',
        from,
        data: 'yes:r1',
        message: {
          message_id: messageId,
          chat,
          reply_markup: call.body.reply_markup,
        },
      },
    });
    const press = await eventually(() =>
      received().find((e) => e.data.message.kind === 'button_reply'),
    );
    expect(press.data).toMatchObject({
      message: { body: 'Sí', buttonPayload: 'yes:r1', contactId: '42' },
      replyTo: { messageId: res.body.id, metadata: { reservationId: 'r1' } },
    });
    await eventually(() =>
      telegram
        .callsOf('answerCallbackQuery')
        .some((c) => c.body.callback_query_id === 'q1'),
    );
  });

  it("asks for the customer's phone with a reply keyboard", async () => {
    const res = await http()
      .post('/tenants/org1/messages')
      .set(auth)
      .send({
        senderId: 'tg1',
        to: '42',
        text: 'Compartí tu teléfono',
        requestContact: 'Compartir mi teléfono',
      })
      .expect(201);
    expect(res.body.buttons).toEqual([
      { label: 'Compartir mi teléfono', requestContact: true },
    ]);
    await eventually(() =>
      telegram
        .callsOf('sendMessage')
        .find((c) => c.body.text === 'Compartí tu teléfono'),
    ).then((call) =>
      expect(call.body.reply_markup).toMatchObject({
        keyboard: [[{ text: 'Compartir mi teléfono', request_contact: true }]],
      }),
    );
  });

  it('fails a message when the customer blocked the bot', async () => {
    telegram.failNext(
      'sendMessage',
      403,
      'Forbidden: bot was blocked by the user',
    );
    const res = await http()
      .post('/tenants/org1/messages')
      .set(auth)
      .send({ senderId: 'tg1', to: '42', text: 'Hola' })
      .expect(201);
    const failed = await eventually(async () => {
      const m = await prisma.message.findUniqueOrThrow({
        where: { id: res.body.id as string },
      });

      return m.status === 'failed' && m;
    });
    expect(failed.error).toBe('Forbidden: bot was blocked by the user');
    await eventually(() =>
      receiver.events.find(
        (e) =>
          e.type === 'message.status' &&
          e.data.messageId === res.body.id &&
          e.data.status === 'failed',
      ),
    );
  });

  it('refuses templates and phones, and has no window', async () => {
    await http()
      .post('/tenants/org1/messages')
      .set(auth)
      .send({
        senderId: 'tg1',
        to: '42',
        template: { id: '7d9f0c7e-1c1a-4f0e-9a51-3c2b1d0e9f00' },
      })
      .expect(400);
    const phone = await http()
      .post('/tenants/org1/messages')
      .set(auth)
      .send({ senderId: 'tg1', to: '+54 9 11 2222-3333', text: 'Hola' })
      .expect(400);
    expect(phone.body.message).toBe('want a Telegram chat id');
    await http()
      .get('/tenants/org1/contacts/77/window')
      .query({ senderId: 'tg1' })
      .set(auth)
      .expect(200, { open: true, expiresAt: null });
  });

  it('sends a broadcast of texts, once per recipient key', async () => {
    const batch = {
      senderId: 'tg1',
      recipients: [
        { to: '42', text: 'Hola Ana', idempotencyKey: 'tg-k1' },
        { to: '43', text: 'Hola Bea', idempotencyKey: 'tg-k2' },
      ],
    };
    const first = await http()
      .post('/tenants/org1/messages/batch')
      .set(auth)
      .send(batch)
      .expect(200);
    expect(first.body.messages).toMatchObject([
      { contactId: '42', body: 'Hola Ana' },
      { contactId: '43', body: 'Hola Bea' },
    ]);
    const again = await http()
      .post('/tenants/org1/messages/batch')
      .set(auth)
      .send(batch)
      .expect(200);
    expect(again.body.messages.map((m: { id: string }) => m.id)).toEqual(
      first.body.messages.map((m: { id: string }) => m.id),
    );
    await eventually(async () => {
      const sent = await prisma.message.count({
        where: { idempotencyKey: { in: ['tg-k1', 'tg-k2'] }, status: 'sent' },
      });

      return sent === 2;
    });

    await http()
      .post('/tenants/org1/messages/batch')
      .set(auth)
      .send({
        senderId: 'tg1',
        recipients: [{ to: '42', idempotencyKey: 'tg-k3' }],
      })
      .expect(400);
    await http()
      .post('/tenants/org1/messages/batch')
      .set(auth)
      .send({ ...batch, templateId: '7d9f0c7e-1c1a-4f0e-9a51-3c2b1d0e9f00' })
      .expect(400);
  });

  it('lists one person on every channel, and their conversations', async () => {
    // A WhatsApp number and a message on it, as the webhook would leave them.
    await prisma.sender.create({
      data: {
        id: 'wa1',
        tenantId: 'org1',
        phoneNumberId: '111',
        wabaId: '222',
        displayPhone: '+54 11',
      },
    });
    await prisma.message.create({
      data: {
        tenantId: 'org1',
        senderId: 'wa1',
        direction: 'in',
        contactId: '5491122223333',
        kind: 'text',
        body: 'por WhatsApp',
        status: 'received',
        externalId: 'wamid.tg-e2e',
      },
    });

    const both = await http()
      .get('/tenants/org1/messages')
      .query('contact=whatsapp:5491122223333&contact=telegram:42&limit=200')
      .set(auth)
      .expect(200);
    const channels = new Set(
      both.body.messages.map((m: { channel: string }) => m.channel),
    );
    expect(channels).toEqual(new Set(['whatsapp', 'telegram']));
    const whatsappOnly = await http()
      .get('/tenants/org1/messages')
      .query({ contactPhone: '+54 9 11 2222-3333' })
      .set(auth)
      .expect(200);
    expect(whatsappOnly.body.messages).toMatchObject([
      {
        channel: 'whatsapp',
        body: 'por WhatsApp',
        contactPhone: '5491122223333',
      },
    ]);

    const conversations = await http()
      .get('/tenants/org1/conversations')
      .set(auth)
      .expect(200);
    expect(conversations.body.conversations).toContainEqual(
      expect.objectContaining({
        senderId: 'tg1',
        channel: 'telegram',
        contactId: '42',
        window: { open: true, expiresAt: null },
      }),
    );
    const thread = await http()
      .get('/tenants/org1/conversations/tg1/42/messages')
      .set(auth)
      .expect(200);
    expect(
      thread.body.messages.every(
        (m: { senderId: string; contactId: string }) =>
          m.senderId === 'tg1' && m.contactId === '42',
      ),
    ).toBe(true);
  });
});
