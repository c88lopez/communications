import {
  Controller,
  Get,
  Headers,
  HttpCode,
  Post,
  Query,
  type RawBodyRequest,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { ZodPipe } from '../common/zod.pipe.js';
import { WebhookService } from './webhook.service.js';

const handshakeQuery = z.object({
  'hub.mode': z.string().optional(),
  'hub.verify_token': z.string().optional(),
  'hub.challenge': z.string().optional(),
});
type HandshakeQuery = z.output<typeof handshakeQuery>;

// Meta's side: no API key, but a verify token for the handshake and a
// signature on every POST. This is the only path the public forward needs.
@Controller('webhooks/whatsapp')
export class WebhookController {
  constructor(private readonly webhook: WebhookService) {}

  @Get()
  handshake(@Query(new ZodPipe(handshakeQuery)) query: HandshakeQuery): string {
    return this.webhook.verify(
      query['hub.mode'],
      query['hub.verify_token'],
      query['hub.challenge'],
    );
  }

  @Post()
  @HttpCode(200)
  async receive(
    @Req() req: RawBodyRequest<Request>,
    @Headers('x-hub-signature-256') signature: string | undefined,
  ): Promise<void> {
    await this.webhook.receive(req.rawBody, signature);
  }
}
