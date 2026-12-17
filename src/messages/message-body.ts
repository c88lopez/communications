import type { Message, Prisma } from '../generated/prisma/client.js';
import { storedButtons, type TelegramButton } from '../telegram/telegram.js';

export type JsonValue = Prisma.JsonValue;

// A message as the API and the events show it.
export interface MessageBody {
  id: string;
  senderId: string;
  channel: Message['channel'];
  direction: Message['direction'];
  // A phone's digits on WhatsApp, a chat id on Telegram.
  contactId: string;
  // contactId on WhatsApp, null on Telegram: the field from before
  // Telegram, kept until padel-admin reads contactId.
  contactPhone: string | null;
  contactName: string | null;
  kind: Message['kind'];
  body: string;
  // Telegram's inline buttons, on an outbound text.
  buttons: TelegramButton[];
  templateId: string | null;
  buttonPayload: string | null;
  status: Message['status'];
  error: string | null;
  metadata: JsonValue;
  idempotencyKey: string | null;
  createdAt: string;
  sentAt: string | null;
  deliveredAt: string | null;
  readAt: string | null;
  failedAt: string | null;
}

const iso = (d: Date | null) => d?.toISOString() ?? null;

export function toMessageBody(m: Message): MessageBody {
  return {
    id: m.id,
    senderId: m.senderId,
    channel: m.channel,
    direction: m.direction,
    contactId: m.contactId,
    contactPhone: m.channel === 'whatsapp' ? m.contactId : null,
    contactName: m.contactName,
    kind: m.kind,
    body: m.body,
    buttons: storedButtons(m.buttons),
    templateId: m.templateId,
    buttonPayload: m.buttonPayload,
    status: m.status,
    error: m.error,
    metadata: m.metadata,
    idempotencyKey: m.idempotencyKey,
    createdAt: m.createdAt.toISOString(),
    sentAt: iso(m.sentAt),
    deliveredAt: iso(m.deliveredAt),
    readAt: iso(m.readAt),
    failedAt: iso(m.failedAt),
  };
}
