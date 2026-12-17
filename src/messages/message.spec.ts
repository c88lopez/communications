import {
  contactIdFor,
  advances,
  decodeCursor,
  encodeCursor,
  phoneDigits,
  serviceWindow,
  statusTimestampField,
} from './message.js';

describe('advances', () => {
  it('moves forward only', () => {
    expect(advances('queued', 'sent')).toBe(true);
    expect(advances('sent', 'read')).toBe(true);
    expect(advances('read', 'delivered')).toBe(false);
    expect(advances('delivered', 'delivered')).toBe(false);
    expect(advances('read', 'sent')).toBe(false);
  });

  it('fails a message only before delivery, and never leaves failed', () => {
    expect(advances('queued', 'failed')).toBe(true);
    expect(advances('sent', 'failed')).toBe(true);
    expect(advances('delivered', 'failed')).toBe(false);
    expect(advances('failed', 'delivered')).toBe(false);
    expect(advances('failed', 'failed')).toBe(false);
  });

  it('records each status in its column', () => {
    expect(statusTimestampField('sent')).toBe('sentAt');
    expect(statusTimestampField('failed')).toBe('failedAt');
  });
});

describe('phoneDigits', () => {
  it('keeps the digits', () => {
    expect(phoneDigits('+54 9 11 1234-5678')).toBe('5491112345678');
  });
});

describe('serviceWindow', () => {
  const now = new Date('2026-12-16T12:00:00Z');

  it('is closed without an inbound message', () => {
    expect(serviceWindow(null, now)).toEqual({ open: false, expiresAt: null });
  });

  it('is open for 24 hours after the last inbound message', () => {
    const last = new Date('2026-12-15T13:00:00Z');
    expect(serviceWindow(last, now)).toEqual({
      open: true,
      expiresAt: new Date('2026-12-16T13:00:00Z'),
    });
    expect(serviceWindow(new Date('2026-12-15T12:00:00Z'), now).open).toBe(
      false,
    );
  });
});

describe('cursors', () => {
  it('round-trips', () => {
    const cursor = {
      createdAt: new Date('2026-12-16T12:00:00.123Z'),
      id: '7d9f0c7e-1c1a-4f0e-9a51-3c2b1d0e9f00',
    };
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
  });

  it('rejects garbage', () => {
    expect(decodeCursor('nope')).toBeNull();
    expect(
      decodeCursor(Buffer.from('not a date|x').toString('base64url')),
    ).toBeNull();
  });
});

describe('contactIdFor', () => {
  it('keeps a WhatsApp number as international digits', () => {
    expect(contactIdFor('whatsapp', '+54 9 11 1234-5678')).toBe(
      '5491112345678',
    );
    expect(contactIdFor('whatsapp', '123')).toBeNull();
    expect(contactIdFor('whatsapp', '1'.repeat(16))).toBeNull();
  });

  it('takes a Telegram chat id as it is', () => {
    expect(contactIdFor('telegram', ' 123456789 ')).toBe('123456789');
    expect(contactIdFor('telegram', '+54 9 11 1234-5678')).toBeNull();
    expect(contactIdFor('telegram', '-100123')).toBeNull();
  });
});
