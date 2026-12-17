import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import { openToken, sealToken } from './token-crypto.js';

// Seals and opens bot tokens with SENDER_TOKEN_KEY.
@Injectable()
export class TokenVault {
  private readonly key?: Buffer;

  constructor(config: ConfigService<Env, true>) {
    const key = config.get('SENDER_TOKEN_KEY', { infer: true });
    this.key = key ? Buffer.from(key, 'base64') : undefined;
  }

  get configured(): boolean {
    return this.key !== undefined;
  }

  // 503 for the API when there's no key: no bot could be used.
  assertConfigured(): void {
    if (!this.configured) {
      throw new ServiceUnavailableException(
        'Telegram is not configured: SENDER_TOKEN_KEY is unset',
      );
    }
  }

  seal(token: string): string {
    this.assertConfigured();

    return sealToken(token, this.key!);
  }

  open(sealed: string): string {
    this.assertConfigured();

    return openToken(sealed, this.key!);
  }
}
