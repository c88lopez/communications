// What the Graph API takes, built from the service's own records. Pure, so
// it's unit-tested without Meta.

// {{1}}, {{2}}...: Meta's positional variables.
const VARIABLE = /\{\{(\d+)\}\}/g;

// How many variables a body has: the highest {{n}}, since Meta requires them
// numbered from 1 without gaps.
export function variableCount(body: string): number {
  let max = 0;
  for (const match of body.matchAll(VARIABLE)) {
    max = Math.max(max, Number(match[1]));
  }

  return max;
}

// Whether the body's variables are {{1}}..{{n}}, each at least once.
export function hasSequentialVariables(body: string): boolean {
  const seen = new Set(
    [...body.matchAll(VARIABLE)].map((match) => Number(match[1])),
  );
  const count = variableCount(body);
  for (let n = 1; n <= count; n++) if (!seen.has(n)) return false;

  return true;
}

// The body as the customer reads it.
export function renderBody(body: string, variables: readonly string[]): string {
  return body.replace(
    VARIABLE,
    (token, n: string) => variables[Number(n) - 1] ?? token,
  );
}

export interface TemplateDefinition {
  name: string;
  language: string;
  category: 'marketing' | 'utility';
  body: string;
  examples: readonly string[];
  buttons: readonly string[];
}

type CreateComponent =
  | { type: 'BODY'; text: string; example?: { body_text: string[][] } }
  | { type: 'BUTTONS'; buttons: { type: 'QUICK_REPLY'; text: string }[] };

// The components of POST /{waba-id}/message_templates (and of an edit).
export function templateComponents(
  template: Pick<TemplateDefinition, 'body' | 'examples' | 'buttons'>,
): CreateComponent[] {
  const components: CreateComponent[] = [
    template.examples.length > 0
      ? {
          type: 'BODY',
          text: template.body,
          example: { body_text: [[...template.examples]] },
        }
      : { type: 'BODY', text: template.body },
  ];
  if (template.buttons.length > 0) {
    components.push({
      type: 'BUTTONS',
      buttons: template.buttons.map((text) => ({ type: 'QUICK_REPLY', text })),
    });
  }

  return components;
}

export function createTemplateRequest(template: TemplateDefinition) {
  return {
    name: template.name,
    language: template.language,
    category: template.category.toUpperCase(),
    components: templateComponents(template),
  };
}

type SendComponent =
  | { type: 'body'; parameters: { type: 'text'; text: string }[] }
  | {
      type: 'button';
      sub_type: 'quick_reply';
      index: string;
      parameters: { type: 'payload'; payload: string }[];
    };

// POST /{phone-number-id}/messages for a template. Each quick reply gets its
// payload, which comes back on the customer's click.
export function templateMessageRequest(input: {
  to: string;
  name: string;
  language: string;
  variables: readonly string[];
  buttonPayloads: readonly string[];
}) {
  const components: SendComponent[] = [];
  if (input.variables.length > 0) {
    components.push({
      type: 'body',
      parameters: input.variables.map((text) => ({ type: 'text', text })),
    });
  }
  input.buttonPayloads.forEach((payload, index) => {
    components.push({
      type: 'button',
      sub_type: 'quick_reply',
      index: String(index),
      parameters: [{ type: 'payload', payload }],
    });
  });

  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: input.to,
    type: 'template',
    template: {
      name: input.name,
      language: { code: input.language },
      ...(components.length > 0 ? { components } : {}),
    },
  };
}

export function textMessageRequest(input: { to: string; body: string }) {
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: input.to,
    type: 'text',
    text: { preview_url: false, body: input.body },
  };
}
