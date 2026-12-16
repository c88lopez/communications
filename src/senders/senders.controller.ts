import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Put,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { ApiKeyGuard } from '../auth/api-key.guard.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { type TenantParams, tenantParams } from '../tenants/tenant.js';
import {
  type SenderBody,
  type SenderInput,
  senderInput,
  type SenderParams,
  senderParams,
  toSenderBody,
} from './sender.dto.js';
import { SendersService } from './senders.service.js';

@Controller('tenants/:tenantId/senders')
@UseGuards(ApiKeyGuard)
export class SendersController {
  constructor(private readonly senders: SendersService) {}

  @Get()
  async list(
    @Param(new ZodPipe(tenantParams)) { tenantId }: TenantParams,
  ): Promise<{ senders: SenderBody[] }> {
    const senders = await this.senders.list(tenantId);

    return { senders: senders.map(toSenderBody) };
  }

  // 201 when the sender is new, 200 when it replaced one.
  @Put(':senderId')
  async put(
    @Param(new ZodPipe(senderParams)) params: SenderParams,
    @Body(new ZodPipe(senderInput)) input: SenderInput,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SenderBody> {
    const { sender, created } = await this.senders.put(params, input);
    res.status(created ? 201 : 200);

    return toSenderBody(sender);
  }

  @Delete(':senderId')
  @HttpCode(204)
  async remove(
    @Param(new ZodPipe(senderParams)) params: SenderParams,
  ): Promise<void> {
    await this.senders.remove(params);
  }
}
