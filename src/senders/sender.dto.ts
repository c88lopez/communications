import { z } from 'zod';
import { clientId } from '../tenants/tenant.js';
import type { Sender } from '../generated/prisma/client.js';

export const senderParams = z.object({
  tenantId: clientId,
  senderId: clientId,
});
export type SenderParams = z.output<typeof senderParams>;

// Meta's ids are numeric strings.
const metaId = z.string().regex(/^\d{1,32}$/, { message: 'want digits' });

export const senderInput = z.object({
  phoneNumberId: metaId,
  wabaId: metaId,
  displayPhone: z.string().trim().min(1).max(32),
  label: z.string().trim().max(100).default(''),
});
export type SenderInput = z.output<typeof senderInput>;

export interface SenderBody {
  id: string;
  phoneNumberId: string;
  wabaId: string;
  displayPhone: string;
  label: string;
  createdAt: string;
  updatedAt: string;
}

export function toSenderBody(s: Sender): SenderBody {
  return {
    id: s.id,
    phoneNumberId: s.phoneNumberId,
    wabaId: s.wabaId,
    displayPhone: s.displayPhone,
    label: s.label,
    createdAt: s.createdAt.toISOString(),
    updatedAt: s.updatedAt.toISOString(),
  };
}
