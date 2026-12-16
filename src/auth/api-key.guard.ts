import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import type { Env } from '../config/env.js';

// Hashed first, so the comparison takes the same time whatever the lengths.
const digest = (value: string) => createHash('sha256').update(value).digest();

// The tenants API is for padel-admin alone: a bearer token, API_KEY. 503
// while the key isn't configured, so a missing Secret can't open the API.
@Injectable()
export class ApiKeyGuard implements CanActivate {
  private readonly key?: Buffer;

  constructor(config: ConfigService<Env, true>) {
    const key = config.get('API_KEY', { infer: true });
    this.key = key ? digest(key) : undefined;
  }

  canActivate(context: ExecutionContext): boolean {
    if (!this.key) {
      throw new ServiceUnavailableException('API_KEY is not configured');
    }
    const header = context.switchToHttp().getRequest<Request>()
      .headers.authorization;
    const token = header?.startsWith('Bearer ')
      ? header.slice('Bearer '.length)
      : '';
    if (!token || !timingSafeEqual(digest(token), this.key)) {
      throw new UnauthorizedException();
    }

    return true;
  }
}
