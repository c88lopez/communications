import { z } from 'zod';
import type { Template } from '../generated/prisma/client.js';
import { hasSequentialVariables, variableCount } from '../meta/payloads.js';
import { clientId } from '../tenants/tenant.js';

export const templateParams = z.object({
  tenantId: clientId,
  templateId: z.uuid(),
});
export type TemplateParams = z.output<typeof templateParams>;

// Meta's limits: a body of 1024 characters, quick replies of 25, at most 10
// buttons.
const content = z
  .object({
    category: z.enum(['marketing', 'utility']),
    body: z.string().trim().min(1).max(1024),
    examples: z.array(z.string().trim().min(1).max(200)).max(50).default([]),
    buttons: z.array(z.string().trim().min(1).max(25)).max(10).default([]),
  })
  .superRefine((t, ctx) => {
    if (!hasSequentialVariables(t.body)) {
      ctx.addIssue({
        code: 'custom',
        path: ['body'],
        message: 'variables must be numbered {{1}}, {{2}}... without gaps',
      });
    }
    if (t.examples.length !== variableCount(t.body)) {
      ctx.addIssue({
        code: 'custom',
        path: ['examples'],
        message: 'want one example for each variable',
      });
    }
  });

export const templateInput = z
  .object({
    wabaId: z.string().regex(/^\d{1,32}$/, { message: 'want digits' }),
    // Meta's rule for names.
    name: z.string().regex(/^[a-z0-9_]{1,512}$/, {
      message: 'want lowercase letters, digits and "_"',
    }),
    language: z.string().regex(/^[a-z]{2,3}(_[A-Z]{2})?$/, {
      message: 'want a language code like es or es_AR',
    }),
  })
  .and(content);
export type TemplateInput = z.output<typeof templateInput>;

// An edit changes the content; the name, language and WABA stay.
export const templateEdit = content;
export type TemplateEdit = z.output<typeof templateEdit>;

export interface TemplateBody {
  id: string;
  wabaId: string;
  name: string;
  language: string;
  category: Template['category'];
  body: string;
  examples: string[];
  buttons: string[];
  metaId: string | null;
  status: Template['status'];
  rejectionReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export function toTemplateBody(t: Template): TemplateBody {
  return {
    id: t.id,
    wabaId: t.wabaId,
    name: t.metaName,
    language: t.language,
    category: t.category,
    body: t.body,
    examples: t.examples,
    buttons: t.buttons,
    metaId: t.metaId,
    status: t.status,
    rejectionReason: t.rejectionReason,
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
  };
}
