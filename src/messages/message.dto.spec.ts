import { batchInput, listQuery, sendInput } from './message.dto.js';

const template = { id: '7d9f0c7e-1c1a-4f0e-9a51-3c2b1d0e9f00' };

describe('sendInput', () => {
  it('keeps the digits of the number and defaults the rest', () => {
    expect(
      sendInput.parse({ senderId: 's1', to: '+54 9 11 1234-5678', template }),
    ).toEqual({
      senderId: 's1',
      to: '5491112345678',
      metadata: {},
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

  it('refuses numbers too short or too long, and big metadata', () => {
    expect(
      sendInput.safeParse({ senderId: 's1', to: '123', text: 'x' }).success,
    ).toBe(false);
    expect(
      sendInput.safeParse({ senderId: 's1', to: '1'.repeat(16), text: 'x' })
        .success,
    ).toBe(false);
    expect(
      sendInput.safeParse({
        senderId: 's1',
        to: '5491112345678',
        text: 'x',
        metadata: { note: 'x'.repeat(5000) },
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
      contactPhone: undefined,
      direction: 'in',
      cursor: undefined,
      limit: 50,
      metadata: { customerId: 'c1', clubId: 'k2' },
    });
  });

  it('refuses a bad cursor or limit', () => {
    expect(listQuery.safeParse({ cursor: 'nope' }).success).toBe(false);
    expect(listQuery.safeParse({ limit: '500' }).success).toBe(false);
  });
});
