import { z } from 'zod';
import { botIdOf } from '../telegram/telegram.js';
import { clientId } from '../tenants/tenant.js';
import type { Sender } from '../generated/prisma/client.js';

export const senderParams = z.object({
  tenantId: clientId,
  senderId: clientId,
});
export type SenderParams = z.output<typeof senderParams>;

// Meta's ids are numeric strings.
const metaId = z.string().regex(/^\d{1,32}$/, { message: 'want digits' });

const label = z.string().trim().max(100).default('');

const whatsappSender = z.object({
  channel: z.literal('whatsapp'),
  phoneNumberId: metaId,
  wabaId: metaId,
  displayPhone: z.string().trim().min(1).max(32),
  label,
});

// The token from @BotFather. The service checks it with getMe and stores it
// encrypted; it's never returned.
const telegramSender = z.object({
  channel: z.literal('telegram'),
  botToken: z
    .string()
    .trim()
    .refine((t) => botIdOf(t) !== null, {
      message: 'want a bot token from @BotFather (<id>:<secret>)',
    }),
  label,
});

// Without a channel, WhatsApp: the API's shape before Telegram.
export const senderInput = z.preprocess(
  (v) =>
    v !== null && typeof v === 'object' && !('channel' in v)
      ? { ...v, channel: 'whatsapp' }
      : v,
  z.discriminatedUnion('channel', [whatsappSender, telegramSender]),
);
export type SenderInput = z.output<typeof senderInput>;

export interface SenderBody {
  id: string;
  channel: Sender['channel'];
  phoneNumberId: string | null;
  wabaId: string | null;
  displayPhone: string | null;
  botUsername: string | null;
  label: string;
  createdAt: string;
  updatedAt: string;
}

export function toSenderBody(s: Sender): SenderBody {
  return {
    id: s.id,
    channel: s.channel,
    phoneNumberId: s.phoneNumberId,
    wabaId: s.wabaId,
    displayPhone: s.displayPhone,
    botUsername: s.botUsername,
    label: s.label,
    createdAt: s.createdAt.toISOString(),
    updatedAt: s.updatedAt.toISOString(),
  };
}
