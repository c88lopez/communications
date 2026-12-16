import {
  createTemplateRequest,
  hasSequentialVariables,
  renderBody,
  templateMessageRequest,
  textMessageRequest,
  variableCount,
} from './payloads.js';

describe('variables', () => {
  it('counts the highest {{n}}', () => {
    expect(variableCount('Hola')).toBe(0);
    expect(variableCount('Hola {{1}}, en {{2}} a las {{3}}')).toBe(3);
    expect(variableCount('{{2}} y {{1}} y {{2}}')).toBe(2);
  });

  it('wants them numbered from 1 without gaps', () => {
    expect(hasSequentialVariables('Hola')).toBe(true);
    expect(hasSequentialVariables('{{1}} {{2}}')).toBe(true);
    expect(hasSequentialVariables('{{2}} {{1}} {{1}}')).toBe(true);
    expect(hasSequentialVariables('{{1}} {{3}}')).toBe(false);
    expect(hasSequentialVariables('{{2}}')).toBe(false);
  });

  it('renders the body with its values, leaving missing ones as written', () => {
    expect(renderBody('Hola {{1}}, en {{2}}', ['Ana', 'Club Norte'])).toBe(
      'Hola Ana, en Club Norte',
    );
    expect(renderBody('{{1}} y {{2}}', ['a'])).toBe('a y {{2}}');
  });
});

describe('createTemplateRequest', () => {
  it('has the body with its examples and the quick replies', () => {
    expect(
      createTemplateRequest({
        name: 'reservation_reminder',
        language: 'es',
        category: 'utility',
        body: 'Hola {{1}}',
        examples: ['Ana'],
        buttons: ['Confirmar', 'Cancelar'],
      }),
    ).toEqual({
      name: 'reservation_reminder',
      language: 'es',
      category: 'UTILITY',
      components: [
        { type: 'BODY', text: 'Hola {{1}}', example: { body_text: [['Ana']] } },
        {
          type: 'BUTTONS',
          buttons: [
            { type: 'QUICK_REPLY', text: 'Confirmar' },
            { type: 'QUICK_REPLY', text: 'Cancelar' },
          ],
        },
      ],
    });
  });

  it('leaves out examples and buttons when there are none', () => {
    expect(
      createTemplateRequest({
        name: 'news',
        language: 'es_AR',
        category: 'marketing',
        body: 'Novedades',
        examples: [],
        buttons: [],
      }).components,
    ).toEqual([{ type: 'BODY', text: 'Novedades' }]);
  });
});

describe('message requests', () => {
  it('sends a template with its variables and button payloads', () => {
    expect(
      templateMessageRequest({
        to: '5491112345678',
        name: 'reservation_reminder',
        language: 'es',
        variables: ['Ana', 'mañana'],
        buttonPayloads: ['confirm:r1', 'cancel:r1'],
      }),
    ).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '5491112345678',
      type: 'template',
      template: {
        name: 'reservation_reminder',
        language: { code: 'es' },
        components: [
          {
            type: 'body',
            parameters: [
              { type: 'text', text: 'Ana' },
              { type: 'text', text: 'mañana' },
            ],
          },
          {
            type: 'button',
            sub_type: 'quick_reply',
            index: '0',
            parameters: [{ type: 'payload', payload: 'confirm:r1' }],
          },
          {
            type: 'button',
            sub_type: 'quick_reply',
            index: '1',
            parameters: [{ type: 'payload', payload: 'cancel:r1' }],
          },
        ],
      },
    });
  });

  it('sends a template without components when it has no values', () => {
    const request = templateMessageRequest({
      to: '1',
      name: 'n',
      language: 'es',
      variables: [],
      buttonPayloads: [],
    });
    expect(request.template).toEqual({ name: 'n', language: { code: 'es' } });
  });

  it('sends text without link previews', () => {
    expect(textMessageRequest({ to: '1', body: 'hola' })).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '1',
      type: 'text',
      text: { preview_url: false, body: 'hola' },
    });
  });
});
