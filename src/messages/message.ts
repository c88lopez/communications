// Rules about messages that don't need a database. Unit-tested.

export const WINDOW_MS = 24 * 60 * 60 * 1000;

export type OutboundStatus =
  'queued' | 'sent' | 'delivered' | 'read' | 'failed';

const RANK: Record<Exclude<OutboundStatus, 'failed'>, number> = {
  queued: 0,
  sent: 1,
  delivered: 2,
  read: 3,
};

// Meta's status webhooks arrive out of order (read before delivered, a
// retry's sent after read), so a status only ever moves forward. failed
// counts only before delivery: a delivered message stays delivered.
export function advances(from: OutboundStatus, to: OutboundStatus): boolean {
  if (from === 'failed') return false;
  if (to === 'failed') return from === 'queued' || from === 'sent';

  return RANK[to] > RANK[from];
}

// The column that records when a message reached a status.
export function statusTimestampField(
  status: Exclude<OutboundStatus, 'queued'>,
) {
  return (
    {
      sent: 'sentAt',
      delivered: 'deliveredAt',
      read: 'readAt',
      failed: 'failedAt',
    } as const
  )[status];
}

// A phone number as Meta writes it (wa_id): digits only, country code first.
// "+54 9 11 1234-5678" -> "5491112345678".
export function phoneDigits(phone: string): string {
  return phone.replace(/\D/g, '');
}

export type Channel = 'whatsapp' | 'telegram';

// The contact as stored: on WhatsApp a phone's digits (any formatting goes;
// it must look like an international number, E.164: up to 15 digits), on
// Telegram a private chat's id. null when it's neither.
export function contactIdFor(channel: Channel, to: string): string | null {
  if (channel === 'telegram')
    return /^\d{1,20}$/.test(to.trim()) ? to.trim() : null;
  const digits = phoneDigits(to);

  return /^\d{8,15}$/.test(digits) ? digits : null;
}

export const CONTACT_FORMAT: Record<Channel, string> = {
  whatsapp: 'want an international number, country code first',
  telegram: 'want a Telegram chat id',
};

// Outside the 24 hours since the customer's last message, only approved
// templates can be sent.
export function serviceWindow(
  lastInboundAt: Date | null | undefined,
  now = new Date(),
): { open: boolean; expiresAt: Date | null } {
  if (!lastInboundAt) return { open: false, expiresAt: null };
  const expiresAt = new Date(lastInboundAt.getTime() + WINDOW_MS);

  return { open: expiresAt > now, expiresAt };
}

// Lists are newest first, paged by (createdAt, id): the cursor is the last
// item's, opaque to clients.
export interface Cursor {
  createdAt: Date;
  id: string;
}

export function encodeCursor(cursor: Cursor): string {
  return Buffer.from(`${cursor.createdAt.toISOString()}|${cursor.id}`).toString(
    'base64url',
  );
}

export function decodeCursor(value: string): Cursor | null {
  const [iso, id] = Buffer.from(value, 'base64url').toString().split('|');
  if (!iso || !id) return null;
  const createdAt = new Date(iso);

  return Number.isNaN(createdAt.getTime()) ? null : { createdAt, id };
}
