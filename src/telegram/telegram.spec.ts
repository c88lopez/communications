import {
  botIdOf,
  callbackExternalId,
  messageExternalId,
  parseUpdate,
  parseUpdates,
  sendMessageRequest,
  storedButtons,
} from './telegram.js';

const TOKEN = '123456789:fake-bot-secret-for-tests-only-0000';
const from = { id: 42, first_name: 'Ana', last_name: 'Gómez' };
const chat = { id: 42, type: 'private' };
const NOW = new Date('2026-12-17T12:00:00Z');

describe('botIdOf', () => {
  it("reads the bot's id from its token", () => {
    expect(botIdOf(TOKEN)).toBe('123456789');
    expect(botIdOf('123456789')).toBeNull();
    expect(botIdOf('abc:fake-bot-secret-for-tests-only-0000')).toBeNull();
    expect(botIdOf('123:short')).toBeNull();
  });
});

describe('sendMessageRequest', () => {
  it('puts each button on its own row', () => {
    expect(
      sendMessageRequest('42', 'Hola', [
        { label: 'Confirmar', payload: 'c:1' },
        { label: 'Cancelar', payload: 'x:1' },
      ]),
    ).toEqual({
      chat_id: '42',
      text: 'Hola',
      reply_markup: {
        inline_keyboard: [
          [{ text: 'Confirmar', callback_data: 'c:1' }],
          [{ text: 'Cancelar', callback_data: 'x:1' }],
        ],
      },
    });
    expect(sendMessageRequest('42', 'Hola', [])).toEqual({
      chat_id: '42',
      text: 'Hola',
    });
  });
});

describe('sendMessageRequest, asking for the phone', () => {
  it('uses a one-time reply keyboard', () => {
    expect(
      sendMessageRequest('42', 'Compartí tu teléfono', [
        { label: 'Compartir mi teléfono', requestContact: true },
      ]),
    ).toEqual({
      chat_id: '42',
      text: 'Compartí tu teléfono',
      reply_markup: {
        keyboard: [[{ text: 'Compartir mi teléfono', request_contact: true }]],
        one_time_keyboard: true,
        resize_keyboard: true,
      },
    });
  });
});

describe('storedButtons', () => {
  it('reads the column, or nothing', () => {
    const buttons = [{ label: 'Sí', payload: 'y' }];
    expect(storedButtons(buttons)).toEqual(buttons);
    expect(storedButtons([])).toEqual([]);
    const contact = [{ label: 'Compartir', requestContact: true }];
    expect(storedButtons(contact)).toEqual(contact);
    expect(storedButtons({ label: 'Sí' })).toEqual([]);
  });
});

describe('parseUpdates', () => {
  it('keeps an unexpected update as its id only', () => {
    expect(
      parseUpdates([
        { update_id: 1, message: { message_id: 5, date: 1, chat, text: 'a' } },
        { update_id: 2, message: { message_id: 'not a number' } },
        { nothing: true },
      ]),
    ).toEqual([
      { update_id: 1, message: { message_id: 5, date: 1, chat, text: 'a' } },
      { update_id: 2 },
    ]);
    expect(parseUpdates(null)).toEqual([]);
  });
});

describe('parseUpdate', () => {
  const message = (fields: object) => ({
    update_id: 1,
    message: { message_id: 7, date: 1_800_000_000, chat, from, ...fields },
  });

  it('reads a text, with what it replies to', () => {
    expect(
      parseUpdate(
        message({ text: '/start abc', reply_to_message: { message_id: 3 } }),
        '99',
        NOW,
      ),
    ).toEqual({
      externalId: 'tg:99:42:7',
      chatId: '42',
      contactName: 'Ana Gómez',
      receivedAt: new Date(1_800_000_000 * 1000),
      kind: 'text',
      body: '/start abc',
      replyToExternalId: 'tg:99:42:3',
    });
  });

  it("takes a shared contact only when it's the customer's own", () => {
    expect(
      parseUpdate(
        message({
          contact: { phone_number: '+54 9 11 1234-5678', user_id: 42 },
        }),
        '99',
      ),
    ).toMatchObject({ kind: 'contact', body: '5491112345678' });
    expect(
      parseUpdate(
        message({
          contact: { phone_number: '+54 9 11 1234-5678', user_id: 7 },
        }),
        '99',
      ),
    ).toMatchObject({ kind: 'unsupported', body: '' });
    expect(
      parseUpdate(
        message({ contact: { phone_number: '+54 9 11 1234-5678' } }),
        '99',
      ),
    ).toMatchObject({ kind: 'unsupported' });
  });

  it('marks anything else unsupported, and ignores groups', () => {
    expect(parseUpdate(message({}), '99')).toMatchObject({
      kind: 'unsupported',
      body: '',
    });
    expect(
      parseUpdate(
        message({ chat: { id: -100, type: 'group' }, text: 'hola' }),
        '99',
      ),
    ).toBeNull();
    expect(parseUpdate({ update_id: 1 }, '99')).toBeNull();
  });

  it("reads a button press, with its label and the message it's on", () => {
    const update = {
      update_id: 2,
      callback_query: {
        id: 'q1',
        from,
        data: 'confirm:r1',
        message: {
          message_id: 8,
          chat,
          reply_markup: {
            inline_keyboard: [
              [{ text: 'Confirmar', callback_data: 'confirm:r1' }],
              [{ text: 'Cancelar', callback_data: 'cancel:r1' }],
            ],
          },
        },
      },
    };
    expect(parseUpdate(update, '99', NOW)).toEqual({
      externalId: 'tg:99:cb:q1',
      chatId: '42',
      contactName: 'Ana Gómez',
      receivedAt: NOW,
      kind: 'button_reply',
      body: 'Confirmar',
      buttonPayload: 'confirm:r1',
      replyToExternalId: 'tg:99:42:8',
      callbackQueryId: 'q1',
    });
    // Without the keyboard, the payload stands in for the label.
    const bare = {
      ...update,
      callback_query: {
        ...update.callback_query,
        message: { message_id: 8, chat },
      },
    };
    expect(parseUpdate(bare, '99', NOW)).toMatchObject({ body: 'confirm:r1' });
  });

  it('names messages per bot and chat', () => {
    expect(messageExternalId('1', '2', 3)).toBe('tg:1:2:3');
    expect(callbackExternalId('1', 'q')).toBe('tg:1:cb:q');
  });
});
