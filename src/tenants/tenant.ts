import { z } from 'zod';

// A tenant id or a client-chosen id (a sender's): opaque to the service,
// kept to characters that are safe in a path.
export const clientId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, {
  message: 'want 1 to 64 letters, digits, "-" or "_"',
});

export const tenantParams = z.object({ tenantId: clientId });
export type TenantParams = z.output<typeof tenantParams>;
