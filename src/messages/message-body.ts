import type { Message, Prisma } from '../generated/prisma/client.js';

export type JsonValue = Prisma.JsonValue;

// A message as the API and the events show it.
export interface MessageBody {
  id: string;
  senderId: string;
  direction: Message['direction'];
  contactPhone: string;
  contactName: string | null;
  kind: Message['kind'];
  body: string;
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
    direction: m.direction,
    contactPhone: m.contactPhone,
    contactName: m.contactName,
    kind: m.kind,
    body: m.body,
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
