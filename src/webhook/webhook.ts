import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

// Meta signs every POST with the app secret: X-Hub-Signature-256 is
// "sha256=" and the hex HMAC-SHA256 of the raw body. Compared in constant
// time.
export function verifySignature(
  rawBody: Buffer,
  header: string | undefined,
  appSecret: string,
): boolean {
  if (!header?.startsWith('sha256=')) return false;
  const given = Buffer.from(header.slice('sha256='.length), 'hex');
  const expected = createHmac('sha256', appSecret).update(rawBody).digest();

  return given.length === expected.length && timingSafeEqual(given, expected);
}

// Only the fields the service reads; Meta sends many more, and new ones
// appear, so everything else passes through unchecked.
const inboundMessage = z.object({
  from: z.string(),
  id: z.string(),
  timestamp: z.string(),
  type: z.string(),
  text: z.object({ body: z.string() }).optional(),
  // A template's quick reply.
  button: z.object({ payload: z.string(), text: z.string() }).optional(),
  // An interactive message's reply button (not sent by the service yet).
  interactive: z
    .object({
      type: z.string(),
      button_reply: z.object({ id: z.string(), title: z.string() }).optional(),
    })
    .optional(),
  // The message replied to: for a quick reply, the template it came on.
  context: z.object({ id: z.string() }).optional(),
});

const status = z.object({
  id: z.string(),
  status: z.string(),
  timestamp: z.string(),
  errors: z
    .array(
      z.object({
        code: z.number().optional(),
        title: z.string().optional(),
        message: z.string().optional(),
        error_data: z.object({ details: z.string().optional() }).optional(),
      }),
    )
    .optional(),
});

const messagesValue = z.object({
  metadata: z.object({ phone_number_id: z.string() }),
  contacts: z
    .array(
      z.object({
        wa_id: z.string(),
        profile: z.object({ name: z.string() }).optional(),
      }),
    )
    .optional(),
  messages: z.array(inboundMessage).optional(),
  statuses: z.array(status).optional(),
});

const templateStatusValue = z.object({
  event: z.string(),
  message_template_id: z.union([z.number(), z.string()]),
  reason: z.string().nullish(),
});

const templateCategoryValue = z.object({
  message_template_id: z.union([z.number(), z.string()]),
  new_category: z.string(),
});

const change = z.object({ field: z.string(), value: z.unknown() });

export const webhookPayload = z.object({
  object: z.string(),
  entry: z.array(z.object({ changes: z.array(change) })),
});
export type WebhookPayload = z.output<typeof webhookPayload>;

export interface InboundMessage {
  phoneNumberId: string;
  externalId: string;
  from: string;
  contactName?: string;
  receivedAt: Date;
  kind: 'text' | 'button_reply' | 'unsupported';
  body: string;
  buttonPayload?: string;
  replyToExternalId?: string;
}

export type DeliveryStatus = 'sent' | 'delivered' | 'read' | 'failed';

export interface StatusUpdate {
  externalId: string;
  status: DeliveryStatus;
  at: Date;
  error?: string;
}

export type TemplateStatus =
  'pending' | 'approved' | 'rejected' | 'paused' | 'disabled';

export interface TemplateUpdate {
  metaId: string;
  status?: TemplateStatus;
  reason?: string;
  category?: 'marketing' | 'utility';
}

export interface ParsedWebhook {
  messages: InboundMessage[];
  statuses: StatusUpdate[];
  templates: TemplateUpdate[];
}

const DELIVERY_STATUSES = new Set<string>([
  'sent',
  'delivered',
  'read',
  'failed',
]);

// Meta's template events, as the service's statuses. Events not listed
// (FLAGGED, REINSTATED, PENDING_DELETION...) leave the status alone.
const TEMPLATE_EVENTS: Record<string, TemplateStatus> = {
  APPROVED: 'approved',
  REJECTED: 'rejected',
  PAUSED: 'paused',
  DISABLED: 'disabled',
  PENDING: 'pending',
  REINSTATED: 'approved',
};

// Meta writes "NONE" as the reason of anything that isn't a rejection.
export function rejectionReason(reason: string | null | undefined) {
  return reason && reason !== 'NONE' ? reason : undefined;
}

export function templateStatusFromMeta(
  status: string,
): TemplateStatus | undefined {
  return TEMPLATE_EVENTS[status];
}

export function categoryFromMeta(category: string) {
  const lower = category.toLowerCase();

  return lower === 'marketing' || lower === 'utility' ? lower : undefined;
}

function unixTime(seconds: string): Date {
  return new Date(Number(seconds) * 1000);
}

function readMessage(
  message: z.output<typeof inboundMessage>,
  phoneNumberId: string,
  contactName: string | undefined,
): InboundMessage {
  const base = {
    phoneNumberId,
    externalId: message.id,
    from: message.from,
    contactName,
    receivedAt: unixTime(message.timestamp),
    replyToExternalId: message.context?.id,
  };
  if (message.type === 'text' && message.text) {
    return { ...base, kind: 'text', body: message.text.body };
  }
  if (message.type === 'button' && message.button) {
    return {
      ...base,
      kind: 'button_reply',
      body: message.button.text,
      buttonPayload: message.button.payload,
    };
  }
  const reply = message.interactive?.button_reply;
  if (message.type === 'interactive' && reply) {
    return {
      ...base,
      kind: 'button_reply',
      body: reply.title,
      buttonPayload: reply.id,
    };
  }

  return { ...base, kind: 'unsupported', body: `[${message.type}]` };
}

function statusError(errors: z.output<typeof status>['errors']) {
  const error = errors?.[0];
  if (!error) return undefined;

  return [error.code, error.error_data?.details ?? error.message ?? error.title]
    .filter((part) => part !== undefined)
    .join(': ');
}

// The parts of a webhook payload the service acts on. A change it doesn't
// know, or one that doesn't match the expected shape, is skipped rather
// than failing the whole payload.
export function parseWebhook(payload: WebhookPayload): ParsedWebhook {
  const parsed: ParsedWebhook = { messages: [], statuses: [], templates: [] };
  for (const entry of payload.entry) {
    for (const { field, value } of entry.changes) {
      if (field === 'messages') {
        const result = messagesValue.safeParse(value);
        if (!result.success) continue;
        const { metadata, contacts, messages, statuses } = result.data;
        const names = new Map(
          (contacts ?? []).map((c) => [c.wa_id, c.profile?.name]),
        );
        for (const message of messages ?? []) {
          parsed.messages.push(
            readMessage(
              message,
              metadata.phone_number_id,
              names.get(message.from),
            ),
          );
        }
        for (const s of statuses ?? []) {
          if (!DELIVERY_STATUSES.has(s.status)) continue;
          parsed.statuses.push({
            externalId: s.id,
            status: s.status as DeliveryStatus,
            at: unixTime(s.timestamp),
            error: statusError(s.errors),
          });
        }
      } else if (field === 'message_template_status_update') {
        const result = templateStatusValue.safeParse(value);
        if (!result.success) continue;
        const status = templateStatusFromMeta(result.data.event);
        if (!status) continue;
        parsed.templates.push({
          metaId: String(result.data.message_template_id),
          status,
          reason:
            status === 'rejected'
              ? rejectionReason(result.data.reason)
              : undefined,
        });
      } else if (field === 'template_category_update') {
        const result = templateCategoryValue.safeParse(value);
        if (!result.success) continue;
        const category = categoryFromMeta(result.data.new_category);
        if (!category) continue;
        parsed.templates.push({
          metaId: String(result.data.message_template_id),
          category,
        });
      }
    }
  }

  return parsed;
}
