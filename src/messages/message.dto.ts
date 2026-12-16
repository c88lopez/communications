import { z } from 'zod';
import { clientId } from '../tenants/tenant.js';
import { decodeCursor, phoneDigits } from './message.js';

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

// Meta's limits on a parameter and a payload.
const variables = z.array(z.string().min(1).max(1024)).max(50).default([]);
const buttonPayloads = z.array(z.string().min(1).max(256)).max(10).default([]);

export const sendInput = z
  .object({
    senderId: clientId,
    to: phone,
    metadata,
    idempotencyKey: idempotencyKey.optional(),
    template: z.object({ id: z.uuid(), variables, buttonPayloads }).optional(),
    // Free text: only inside the 24-hour window.
    text: z.string().trim().min(1).max(4096).optional(),
  })
  .refine((m) => (m.template === undefined) !== (m.text === undefined), {
    message: 'want either template or text',
  });
export type SendInput = z.output<typeof sendInput>;

// A broadcast: one template, many recipients. Each needs its own key, so a
// retried batch sends nobody twice.
export const batchInput = z.object({
  senderId: clientId,
  templateId: z.uuid(),
  recipients: z
    .array(
      z.object({
        to: phone,
        variables,
        buttonPayloads,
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
export const listQuery = z
  .looseObject({
    senderId: clientId.optional(),
    contactPhone: phone.optional(),
    direction: z.enum(['in', 'out']).optional(),
    cursor,
    limit,
  })
  .transform(
    ({ senderId, contactPhone, direction, cursor, limit, ...rest }) => {
      const metadata: Record<string, string> = {};
      for (const [key, value] of Object.entries(rest)) {
        if (key.startsWith('metadata.') && typeof value === 'string') {
          metadata[key.slice('metadata.'.length)] = value;
        }
      }

      return { senderId, contactPhone, direction, cursor, limit, metadata };
    },
  );
export type ListQuery = z.output<typeof listQuery>;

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
  contactPhone: phone,
});
export type ContactParams = z.output<typeof contactParams>;

export const windowQuery = z.object({ senderId: clientId });
export type WindowQuery = z.output<typeof windowQuery>;
