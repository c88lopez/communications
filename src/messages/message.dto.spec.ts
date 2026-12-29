import { batchInput, dailyQuery, listQuery, sendInput } from './message.dto.js';

const template = { id: '7d9f0c7e-1c1a-4f0e-9a51-3c2b1d0e9f00' };

describe('sendInput', () => {
  // The number is checked against the sender's channel (contactIdFor).
  it('keeps the contact as given and defaults the rest', () => {
    expect(
      sendInput.parse({ senderId: 's1', to: ' +54 9 11 1234-5678 ', template }),
    ).toEqual({
      senderId: 's1',
      to: '+54 9 11 1234-5678',
      metadata: {},
      buttons: [],
      template: { ...template, variables: [], buttonPayloads: [] },
    });
  });

  it('wants either a template or text', () => {
    expect(
      sendInput.safeParse({ senderId: 's1', to: '5491112345678' }).success,
    ).toBe(false);
    expect(
      sendInput.safeParse({
        senderId: 's1',
        to: '5491112345678',
        template,
        text: 'hola',
      }).success,
    ).toBe(false);
  });

  it('refuses big metadata and long button payloads', () => {
    expect(
      sendInput.safeParse({
        senderId: 's1',
        to: '5491112345678',
        text: 'x',
        metadata: { note: 'x'.repeat(5000) },
      }).success,
    ).toBe(false);
    const withPayload = (payload: string) =>
      sendInput.safeParse({
        senderId: 's1',
        to: '42',
        text: 'x',
        buttons: [{ label: 'Sí', payload }],
      }).success;
    expect(withPayload('a'.repeat(64))).toBe(true);
    // 33 two-byte characters: 66 bytes.
    expect(withPayload('ñ'.repeat(33))).toBe(false);
  });
});

describe('sendInput, asking for the phone', () => {
  it('takes requestContact instead of buttons', () => {
    const base = { senderId: 's1', to: '42', text: 'x' };
    expect(
      sendInput.parse({ ...base, requestContact: 'Compartir' }).requestContact,
    ).toBe('Compartir');
    expect(
      sendInput.safeParse({
        ...base,
        requestContact: 'Compartir',
        buttons: [{ label: 'Sí', payload: 'y' }],
      }).success,
    ).toBe(false);
  });
});

describe('batchInput', () => {
  const recipient = (key: string) => ({
    to: '5491112345678',
    idempotencyKey: key,
  });

  it('wants a unique key per recipient', () => {
    expect(
      batchInput.safeParse({
        senderId: 's1',
        templateId: template.id,
        recipients: [recipient('a'), recipient('b')],
      }).success,
    ).toBe(true);
    expect(
      batchInput.safeParse({
        senderId: 's1',
        templateId: template.id,
        recipients: [recipient('a'), recipient('a')],
      }).success,
    ).toBe(false);
  });
});

describe('listQuery', () => {
  it('collects metadata.<key> parameters into the filter', () => {
    expect(
      listQuery.parse({
        'metadata.customerId': 'c1',
        'metadata.clubId': 'k2',
        direction: 'in',
        other: 'ignored',
      }),
    ).toEqual({
      senderId: undefined,
      contacts: [],
      direction: 'in',
      cursor: undefined,
      limit: 50,
      metadata: { customerId: 'c1', clubId: 'k2' },
    });
  });

  it('takes contacts on any channel, and contactPhone as WhatsApp', () => {
    expect(listQuery.parse({ contact: 'telegram:42' }).contacts).toEqual([
      { channel: 'telegram', contactId: '42' },
    ]);
    expect(
      listQuery.parse({
        contact: ['whatsapp:5491112345678', 'telegram:42'],
        contactPhone: '+54 9 11 2222-3333',
      }).contacts,
    ).toEqual([
      { channel: 'whatsapp', contactId: '5491112345678' },
      { channel: 'telegram', contactId: '42' },
      { channel: 'whatsapp', contactId: '5491122223333' },
    ]);
    expect(listQuery.safeParse({ contact: 'sms:42' }).success).toBe(false);
    expect(listQuery.safeParse({ contact: '42' }).success).toBe(false);
  });

  it('refuses a bad cursor or limit', () => {
    expect(listQuery.safeParse({ cursor: 'nope' }).success).toBe(false);
    expect(listQuery.safeParse({ limit: '500' }).success).toBe(false);
  });
});

describe('dailyQuery', () => {
  const week = {
    from: '2026-12-28',
    to: '2027-01-03',
    timeZone: 'America/Argentina/Buenos_Aires',
  };
  const accepts = (change: object) =>
    dailyQuery.safeParse({ ...week, ...change }).success;

  it('takes a range of days in a time zone', () => {
    expect(dailyQuery.parse({ ...week, direction: 'in' })).toEqual({
      ...week,
      direction: 'in',
    });
    expect(accepts({ to: week.from })).toBe(true);
  });

  it('refuses a backwards or too long range', () => {
    expect(accepts({ to: '2026-12-27' })).toBe(false);
    expect(accepts({ to: '2027-12-28' })).toBe(true);
    expect(accepts({ to: '2027-12-29' })).toBe(false);
  });

  it('refuses unknown zones and offsets', () => {
    expect(accepts({ timeZone: 'Mars/Olympus' })).toBe(false);
    expect(accepts({ timeZone: '+03:00' })).toBe(false);
  });
});
