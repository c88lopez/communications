import { z } from 'zod';
import { clientId } from '../tenants/tenant.js';
import { type Channel, decodeCursor, phoneDigits } from './message.js';

// Any formatting goes; what's stored is the digits, which must look like an
// international number (E.164: up to 15 digits).
export const phone = z
  .string()
  .transform(phoneDigits)
  .pipe(
    z.string().regex(/^\d{8,15}$/, {
      message: 'want an international number, country code first',
    }),
  );

// The client's own data, returned as given: an object of at most 4 KB.
const metadata = z
  .record(z.string(), z.json())
  .default({})
  .refine((m) => JSON.stringify(m).length <= 4096, {
    message: 'metadata is limited to 4 KB',
  });

const idempotencyKey = z.string().min(1).max(200);

// A phone on WhatsApp, a chat id on Telegram: checked against the sender's
// channel (contactIdFor).
const to = z.string().trim().min(1).max(32);

// Telegram's inline buttons: a payload is at most 64 bytes.
const buttons = z
  .array(
    z.object({
      label: z.string().trim().min(1).max(64),
      payload: z
        .string()
        .min(1)
        .refine((p) => Buffer.byteLength(p) <= 64, {
          message: 'a payload is at most 64 bytes',
        }),
    }),
  )
  .max(10)
  .default([]);

const text = z.string().trim().min(1).max(4096);

// Meta's limits on a parameter and a payload.
const variables = z.array(z.string().min(1).max(1024)).max(50).default([]);
const buttonPayloads = z.array(z.string().min(1).max(256)).max(10).default([]);

export const sendInput = z
  .object({
    senderId: clientId,
    to,
    metadata,
    idempotencyKey: idempotencyKey.optional(),
    // WhatsApp only.
    template: z.object({ id: z.uuid(), variables, buttonPayloads }).optional(),
    // On WhatsApp only inside the 24-hour window; on Telegram any time, with
    // buttons if wanted.
    text: text.optional(),
    buttons,
    // Telegram: a button that asks for the customer's own phone, labelled
    // with this. Instead of buttons.
    requestContact: z.string().trim().min(1).max(64).optional(),
  })
  .refine((m) => (m.template === undefined) !== (m.text === undefined), {
    message: 'want either template or text',
  })
  .refine((m) => !(m.requestContact && m.buttons.length > 0), {
    message: 'want either buttons or requestContact',
  });
export type SendInput = z.output<typeof sendInput>;

// A broadcast: on WhatsApp one template, on Telegram each recipient's text
// (the client renders it). Each recipient needs its own key, so a retried
// batch sends nobody twice.
export const batchInput = z.object({
  senderId: clientId,
  templateId: z.uuid().optional(),
  recipients: z
    .array(
      z.object({
        to,
        variables,
        buttonPayloads,
        text: text.optional(),
        buttons,
        metadata,
        idempotencyKey,
      }),
    )
    .min(1)
    .max(1000)
    .refine(
      (rs) => new Set(rs.map((r) => r.idempotencyKey)).size === rs.length,
      { message: 'idempotency keys must be unique in a batch' },
    ),
});
export type BatchInput = z.output<typeof batchInput>;

const cursor = z
  .string()
  .transform((value, ctx) => {
    const decoded = decodeCursor(value);
    if (!decoded) {
      ctx.addIssue({ code: 'custom', message: 'invalid cursor' });

      return z.NEVER;
    }

    return decoded;
  })
  .optional();

const limit = z.coerce.number().int().min(1).max(200).default(50);

// GET .../messages. The metadata filter comes as metadata.<key>=<value>
// parameters, matched as strings: ?metadata.customerId=c1&metadata.clubId=k2
//
// contact=<channel>:<id>, repeatable (up to 20), lists one person's messages
// on every channel at once: ?contact=whatsapp:5491122223333&contact=telegram:42.
// contactPhone=<phone> is contact=whatsapp:<digits>, the filter from before
// Telegram.
const contact = z
  .string()
  .regex(/^(whatsapp|telegram):\d{1,20}$/, {
    message: 'want <channel>:<id>, like whatsapp:5491122223333',
  })
  .transform((v) => {
    const [channel, contactId] = v.split(':') as [Channel, string];

    return { channel, contactId };
  });

export const listQuery = z
  .looseObject({
    senderId: clientId.optional(),
    contact: z
      .union([contact.transform((c) => [c]), z.array(contact).max(20)])
      .optional(),
    contactPhone: phone.optional(),
    direction: z.enum(['in', 'out']).optional(),
    cursor,
    limit,
  })
  .transform(
    ({
      senderId,
      contact,
      contactPhone,
      direction,
      cursor,
      limit,
      ...rest
    }) => {
      const metadata: Record<string, string> = {};
      for (const [key, value] of Object.entries(rest)) {
        if (key.startsWith('metadata.') && typeof value === 'string') {
          metadata[key.slice('metadata.'.length)] = value;
        }
      }
      const contacts = [
        ...(contact ?? []),
        ...(contactPhone
          ? [{ channel: 'whatsapp' as const, contactId: contactPhone }]
          : []),
      ];

      return { senderId, contacts, direction, cursor, limit, metadata };
    },
  );
export type ListQuery = z.output<typeof listQuery>;

// An IANA name. Offsets are refused: Intl takes "+03:00", which Postgres reads
// with the opposite sign.
const timeZone = z.string().refine(
  (value) => {
    if (!/^[A-Za-z]/.test(value)) return false;
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: value });

      return true;
    } catch {
      return false;
    }
  },
  { message: 'want an IANA time zone, like America/Argentina/Buenos_Aires' },
);

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_DAYS = 366;

// GET .../contacts/daily: calendar days in timeZone, both ends included.
export const dailyQuery = z
  .object({
    from: z.iso.date(),
    to: z.iso.date(),
    timeZone,
    direction: z.enum(['in', 'out']).optional(),
  })
  .refine(
    ({ from, to }) => {
      const days = (Date.parse(to) - Date.parse(from)) / DAY_MS + 1;

      return days >= 1 && days <= MAX_DAYS;
    },
    { message: `want from up to to, at most ${MAX_DAYS} days` },
  );
export type DailyQuery = z.output<typeof dailyQuery>;

export const conversationsQuery = z.object({
  senderId: clientId.optional(),
  // Conversations whose last message is older than this: the previous
  // page's nextBefore.
  before: z.iso
    .datetime()
    .transform((v) => new Date(v))
    .optional(),
  limit,
});
export type ConversationsQuery = z.output<typeof conversationsQuery>;

export const contactParams = z.object({
  tenantId: clientId,
  contactId: to,
});

export const conversationParams = z.object({
  tenantId: clientId,
  senderId: clientId,
  contactId: to,
});
export type ConversationParams = z.output<typeof conversationParams>;
export type ContactParams = z.output<typeof contactParams>;

export const windowQuery = z.object({ senderId: clientId });
export type WindowQuery = z.output<typeof windowQuery>;
