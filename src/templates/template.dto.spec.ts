import { templateEdit, templateInput } from './template.dto.js';

const valid = {
  wabaId: '1234',
  name: 'reservation_reminder',
  language: 'es',
  category: 'utility',
  body: 'Hola {{1}}, tu reserva es {{2}}',
  examples: ['Ana', 'mañana a las 18'],
  buttons: ['Confirmar', 'Cancelar'],
};

describe('templateInput', () => {
  it('accepts a template with an example per variable', () => {
    expect(templateInput.parse(valid)).toEqual(valid);
  });

  it("follows Meta's naming rules", () => {
    expect(
      templateInput.safeParse({ ...valid, name: 'Reminder' }).success,
    ).toBe(false);
    expect(
      templateInput.safeParse({ ...valid, language: 'spanish' }).success,
    ).toBe(false);
    expect(
      templateInput.safeParse({ ...valid, language: 'es_AR' }).success,
    ).toBe(true);
  });

  it('wants variables without gaps and one example each', () => {
    expect(
      templateInput.safeParse({ ...valid, body: 'Hola {{1}} {{3}}' }).success,
    ).toBe(false);
    expect(
      templateInput.safeParse({ ...valid, examples: ['Ana'] }).success,
    ).toBe(false);
  });

  it('limits quick replies to 25 characters', () => {
    expect(
      templateInput.safeParse({ ...valid, buttons: ['x'.repeat(26)] }).success,
    ).toBe(false);
  });
});

describe('templateEdit', () => {
  it('takes the content only', () => {
    expect(
      templateEdit.parse({ category: 'marketing', body: 'Novedades' }),
    ).toEqual({
      category: 'marketing',
      body: 'Novedades',
      examples: [],
      buttons: [],
    });
  });
});
