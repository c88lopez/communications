import { ServiceUnavailableException } from '@nestjs/common';
import type { PrismaClient } from '../generated/prisma/client.js';

// The Prisma client, or a 503 when DATABASE_URL is unset.
export function database(prisma: PrismaClient | null): PrismaClient {
  if (!prisma) {
    throw new ServiceUnavailableException('Postgres is not configured');
  }

  return prisma;
}
