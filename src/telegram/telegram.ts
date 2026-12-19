import { z } from 'zod';

// Telegram's Bot API, as far as the service uses it: ids, the updates it
// reads and the messages it sends. Pure; unit-tested.

// A token is "<bot id>:<secret>"; the id is the bot's user id, which getMe
// confirms.
const TOKEN = /^(\d{1,20}):[\w-]{30,}$/;

export function botIdOf(token: string): string | null {
  return TOKEN.exec(token)?.[1] ?? null;
}

// Message ids are unique per chat only, so the external id names the bot
// and the chat too. A button press has its own (callback query) id.
export const messageExternalId = (
  botId: string,
  chatId: string,
  messageId: number,
) => `tg:${botId}:${chatId}:${messageId}`;

export const callbackExternalId = (botId: string, queryId: string) =>
  `tg:${botId}:cb:${queryId}`;

// A private chat's id is the user's id: positive, up to 52 bits.
export const CHAT_ID = /^\d{1,20}$/;

// An inline button, or the one reply-keyboard button that asks for the
// customer's phone ("share my contact"), which Telegram can't put inline.
export type TelegramButton =
  { label: string; payload: string } | { label: string; requestContact: true };

const storedButton = z.union([
  z.object({ label: z.string(), payload: z.string() }),
  z.object({ label: z.string(), requestContact: z.literal(true) }),
]);

// A message's stored buttons (its buttons column).
export function storedButtons(value: unknown): TelegramButton[] {
  const parsed = z.array(storedButton).safeParse(value);

  return parsed.success ? parsed.data : [];
}

// sendMessage's body: the text, with one inline button per row, or the
// phone request as a one-time reply keyboard.
export function sendMessageRequest(
  chatId: string,
  text: string,
  buttons: TelegramButton[],
): Record<string, unknown> {
  const contact = buttons.find((b) => 'requestContact' in b);
  if (contact) {
    return {
      chat_id: chatId,
      text,
      reply_markup: {
        keyboard: [[{ text: contact.label, request_contact: true }]],
        one_time_keyboard: true,
        resize_keyboard: true,
      },
    };
  }

  return {
    chat_id: chatId,
    text,
    ...(buttons.length > 0
      ? {
          reply_markup: {
            inline_keyboard: buttons.map((b) => [
              { text: b.label, callback_data: 'payload' in b ? b.payload : '' },
            ]),
          },
        }
      : {}),
  };
}

const user = z.object({
  id: z.number(),
  first_name: z.string(),
  last_name: z.string().optional(),
});
const chat = z.object({ id: z.number(), type: z.string() });
const keyboard = z.object({
  inline_keyboard: z.array(
    z.array(
      z.object({ text: z.string(), callback_data: z.string().optional() }),
    ),
  ),
});

// Only the fields the service reads; Telegram sends many more, and update
// types the service ignores (edits, channel posts...) parse to just the id.
export const telegramUpdate = z.object({
  update_id: z.number(),
  message: z
    .object({
      message_id: z.number(),
      date: z.number(),
      chat,
      from: user.optional(),
      text: z.string().optional(),
      // "Share my phone": user_id says whose number it is.
      contact: z
        .object({ phone_number: z.string(), user_id: z.number().optional() })
        .optional(),
      reply_to_message: z.object({ message_id: z.number() }).optional(),
    })
    .optional(),
  // An inline button pressed: data is its payload, message the one it's on.
  callback_query: z
    .object({
      id: z.string(),
      from: user,
      data: z.string().optional(),
      message: z
        .object({
          message_id: z.number(),
          chat,
          reply_markup: keyboard.optional(),
        })
        .optional(),
    })
    .optional(),
});
export type TelegramUpdate = z.output<typeof telegramUpdate>;

// getUpdates' result: each update parsed on its own, so one with an
// unexpected shape is kept as its id only (and ignored) instead of failing
// the rest.
export function parseUpdates(result: unknown): TelegramUpdate[] {
  if (!Array.isArray(result)) return [];

  return result.flatMap((raw: unknown) => {
    const parsed = telegramUpdate.safeParse(raw);
    if (parsed.success) return [parsed.data];
    const id = z.object({ update_id: z.number() }).safeParse(raw);

    return id.success ? [{ update_id: id.data.update_id }] : [];
  });
}

export interface TelegramInbound {
  externalId: string;
  chatId: string;
  contactName?: string;
  receivedAt: Date;
  kind: 'text' | 'button_reply' | 'contact' | 'unsupported';
  body: string;
  buttonPayload?: string;
  replyToExternalId?: string;
  // To answer, so the button stops spinning in the customer's app.
  callbackQueryId?: string;
}

const nameOf = (u: z.output<typeof user>) =>
  [u.first_name, u.last_name].filter(Boolean).join(' ');

// What the customer did, as a message to store; null for anything the
// service ignores (groups, edits, service messages).
export function parseUpdate(
  update: TelegramUpdate,
  botId: string,
  now = new Date(),
): TelegramInbound | null {
  const { message, callback_query: query } = update;
  if (message) {
    if (message.chat.type !== 'private') return null;
    const chatId = String(message.chat.id);
    const base = {
      externalId: messageExternalId(botId, chatId, message.message_id),
      chatId,
      contactName: message.from ? nameOf(message.from) : undefined,
      receivedAt: new Date(message.date * 1000),
      replyToExternalId: message.reply_to_message
        ? messageExternalId(botId, chatId, message.reply_to_message.message_id)
        : undefined,
    };
    if (message.text !== undefined) {
      return { ...base, kind: 'text', body: message.text };
    }
    // Only the customer's own number: a contact card of someone else is
    // nobody's verified phone.
    if (
      message.contact &&
      message.from &&
      message.contact.user_id === message.from.id
    ) {
      const digits = message.contact.phone_number.replace(/\D/g, '');

      return { ...base, kind: 'contact', body: digits };
    }

    return { ...base, kind: 'unsupported', body: '' };
  }
  if (query?.message && query.data !== undefined) {
    if (query.message.chat.type !== 'private') return null;
    const chatId = String(query.message.chat.id);
    const label = query.message.reply_markup?.inline_keyboard
      .flat()
      .find((b) => b.callback_data === query.data)?.text;

    return {
      externalId: callbackExternalId(botId, query.id),
      chatId,
      contactName: nameOf(query.from),
      receivedAt: now,
      kind: 'button_reply',
      body: label ?? query.data,
      buttonPayload: query.data,
      replyToExternalId: messageExternalId(
        botId,
        chatId,
        query.message.message_id,
      ),
      callbackQueryId: query.id,
    };
  }

  return null;
}
