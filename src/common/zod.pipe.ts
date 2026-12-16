import { BadRequestException, type PipeTransform } from '@nestjs/common';
import type { z } from 'zod';

// Request data (a body, the params, the query) validated by a zod schema:
// the handler gets the schema's output, or the client a 400 with zod's
// issues.
export class ZodPipe<S extends z.ZodType> implements PipeTransform<
  unknown,
  z.output<S>
> {
  constructor(private readonly schema: S) {}

  transform(input: unknown): z.output<S> {
    const result = this.schema.safeParse(input);
    if (!result.success) {
      throw new BadRequestException({
        message: 'invalid request',
        issues: result.error.issues,
      });
    }

    return result.data;
  }
}
