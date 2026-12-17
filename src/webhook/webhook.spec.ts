import { createHmac } from 'node:crypto';
import {
  parseWebhook,
  templateStatusFromMeta,
  verifySignature,
  type WebhookPayload,
  webhookPayload,
} from './webhook.js';

const sign = (body: Buffer, secret: string) =>
  'sha256=' + createHmac('sha256', secret).update(body).digest('hex');

describe('verifySignature', () => {
  const body = Buffer.from('{"object":"whatsapp_business_account"}');

  it("accepts Meta's signature over the raw body", () => {
    expect(verifySignature(body, sign(body, 'app-secret'), 'app-secret')).toBe(
      true,
    );
  });

  it('refuses another secret, another body, or a malformed header', () => {
    expect(verifySignature(body, sign(body, 'other'), 'app-secret')).toBe(
      false,
    );
    expect(
      verifySignature(
        Buffer.from('{}'),
        sign(body, 'app-secret'),
        'app-secret',
      ),
    ).toBe(false);
    expect(verifySignature(body, undefined, 'app-secret')).toBe(false);
    expect(verifySignature(body, 'sha1=abc', 'app-secret')).toBe(false);
    expect(verifySignature(body, 'sha256=abc', 'app-secret')).toBe(false);
  });
});

function payload(changes: { field: string; value: object }[]): WebhookPayload {
  return webhookPayload.parse({
    object: 'whatsapp_business_account',
    entry: [{ id: 'waba', changes }],
  });
}

describe('parseWebhook', () => {
  it('reads text, quick replies and other messages', () => {
    const parsed = parseWebhook(
      payload([
        {
          field: 'messages',
          value: {
            messaging_product: 'whatsapp',
            metadata: { display_phone_number: '1', phone_number_id: 'pn1' },
            contacts: [{ wa_id: '5491100000001', profile: { name: 'Ana' } }],
            messages: [
              {
                from: '5491100000001',
                id: 'wamid.1',
                timestamp: '1797400000',
                type: 'text',
                text: { body: '¿Hay turno mañana?' },
              },
              {
                from: '5491100000001',
                id: 'wamid.2',
                timestamp: '1797400001',
                type: 'button',
                button: { payload: 'confirm:r1', text: 'Confirmar' },
                context: { from: '1', id: 'wamid.out' },
              },
              {
                from: '5491100000002',
                id: 'wamid.3',
                timestamp: '1797400002',
                type: 'image',
                image: { id: 'media' },
              },
            ],
          },
        },
      ]),
    );
    expect(parsed.messages).toEqual([
      {
        phoneNumberId: 'pn1',
        externalId: 'wamid.1',
        from: '5491100000001',
        contactName: 'Ana',
        receivedAt: new Date(1797400000 * 1000),
        kind: 'text',
        body: '¿Hay turno mañana?',
        replyToExternalId: undefined,
      },
      {
        phoneNumberId: 'pn1',
        externalId: 'wamid.2',
        from: '5491100000001',
        contactName: 'Ana',
        receivedAt: new Date(1797400001 * 1000),
        kind: 'button_reply',
        body: 'Confirmar',
        buttonPayload: 'confirm:r1',
        replyToExternalId: 'wamid.out',
      },
      {
        phoneNumberId: 'pn1',
        externalId: 'wamid.3',
        from: '5491100000002',
        contactName: undefined,
        receivedAt: new Date(1797400002 * 1000),
        kind: 'unsupported',
        body: '[image]',
        replyToExternalId: undefined,
      },
    ]);
  });

  it('reads an interactive button reply', () => {
    const parsed = parseWebhook(
      payload([
        {
          field: 'messages',
          value: {
            metadata: { phone_number_id: 'pn1' },
            messages: [
              {
                from: '1',
                id: 'wamid.4',
                timestamp: '1',
                type: 'interactive',
                interactive: {
                  type: 'button_reply',
                  button_reply: { id: 'yes', title: 'Sí' },
                },
              },
            ],
          },
        },
      ]),
    );
    expect(parsed.messages[0]).toMatchObject({
      kind: 'button_reply',
      body: 'Sí',
      buttonPayload: 'yes',
    });
  });

  it('reads delivery statuses, with the first error', () => {
    const parsed = parseWebhook(
      payload([
        {
          field: 'messages',
          value: {
            metadata: { phone_number_id: 'pn1' },
            statuses: [
              { id: 'wamid.o1', status: 'delivered', timestamp: '10' },
              {
                id: 'wamid.o2',
                status: 'failed',
                timestamp: '11',
                errors: [
                  {
                    code: 131026,
                    title: 'Message undeliverable',
                    error_data: { details: 'not on WhatsApp' },
                  },
                ],
              },
              { id: 'wamid.o3', status: 'deleted', timestamp: '12' },
            ],
          },
        },
      ]),
    );
    expect(parsed.statuses).toEqual([
      {
        externalId: 'wamid.o1',
        status: 'delivered',
        at: new Date(10_000),
        error: undefined,
      },
      {
        externalId: 'wamid.o2',
        status: 'failed',
        at: new Date(11_000),
        error: '131026: not on WhatsApp',
      },
    ]);
  });

  it('reads template reviews and recategorizations', () => {
    const parsed = parseWebhook(
      payload([
        {
          field: 'message_template_status_update',
          value: {
            event: 'REJECTED',
            message_template_id: 123,
            message_template_name: 'news',
            message_template_language: 'es',
            reason: 'INVALID_FORMAT',
          },
        },
        {
          field: 'message_template_status_update',
          value: {
            event: 'APPROVED',
            message_template_id: '124',
            reason: 'NONE',
          },
        },
        {
          field: 'message_template_status_update',
          value: { event: 'FLAGGED', message_template_id: '125' },
        },
        {
          field: 'template_category_update',
          value: { message_template_id: 126, new_category: 'MARKETING' },
        },
      ]),
    );
    expect(parsed.templates).toEqual([
      { metaId: '123', status: 'rejected', reason: 'INVALID_FORMAT' },
      { metaId: '124', status: 'approved', reason: undefined },
      { metaId: '126', category: 'marketing' },
    ]);
  });

  it('skips fields it does not know and values it cannot read', () => {
    const parsed = parseWebhook(
      payload([
        { field: 'account_update', value: { event: 'x' } },
        { field: 'messages', value: { nothing: true } },
        { field: 'message_template_status_update', value: {} },
      ]),
    );
    expect(parsed).toEqual({ messages: [], statuses: [], templates: [] });
  });
});

describe('templateStatusFromMeta', () => {
  it('maps the review states and ignores the rest', () => {
    expect(templateStatusFromMeta('APPROVED')).toBe('approved');
    expect(templateStatusFromMeta('REINSTATED')).toBe('approved');
    expect(templateStatusFromMeta('PENDING_DELETION')).toBeUndefined();
  });
});
