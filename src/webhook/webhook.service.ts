import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { timingSafeEqual } from 'node:crypto';
import type { Env } from '../config/env.js';
import { QueueAccess } from '../queues/queues.module.js';
import { verifySignature, webhookPayload } from './webhook.js';

const sameText = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

@Injectable()
export class WebhookService {
  private readonly appSecret?: string;
  private readonly verifyToken?: string;

  constructor(
    config: ConfigService<Env, true>,
    private readonly queues: QueueAccess,
  ) {
    this.appSecret = config.get('WHATSAPP_APP_SECRET', { infer: true });
    this.verifyToken = config.get('WHATSAPP_VERIFY_TOKEN', { infer: true });
  }

  // Meta's handshake when the webhook URL is saved in the app: echo the
  // challenge if the token is ours.
  verify(
    mode: string | undefined,
    token: string | undefined,
    challenge: string | undefined,
  ): string {
    if (!this.verifyToken) {
      throw new ServiceUnavailableException(
        'WHATSAPP_VERIFY_TOKEN is not configured',
      );
    }
    if (
      mode !== 'subscribe' ||
      !token ||
      !sameText(token, this.verifyToken) ||
      !challenge
    ) {
      throw new ForbiddenException();
    }

    return challenge;
  }

  // Checks the signature and queues the payload: the work happens in the
  // inbound queue, so Meta gets its 200 in milliseconds.
  async receive(
    rawBody: Buffer | undefined,
    signature: string | undefined,
  ): Promise<void> {
    if (!this.appSecret) {
      throw new ServiceUnavailableException(
        'WHATSAPP_APP_SECRET is not configured',
      );
    }
    if (!rawBody || !verifySignature(rawBody, signature, this.appSecret)) {
      throw new UnauthorizedException('invalid signature');
    }
    let json: unknown;
    try {
      json = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new BadRequestException('invalid JSON');
    }
    const result = webhookPayload.safeParse(json);
    if (!result.success) throw new BadRequestException('unexpected payload');
    await this.queues.add('inbound', result.data.object, {
      payload: result.data,
    });
  }
}
