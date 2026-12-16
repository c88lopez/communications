import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import { ApiKeyGuard } from '../auth/api-key.guard.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { type TenantParams, tenantParams } from '../tenants/tenant.js';
import {
  type TemplateBody,
  type TemplateEdit,
  templateEdit,
  type TemplateInput,
  templateInput,
  type TemplateParams,
  templateParams,
  toTemplateBody,
} from './template.dto.js';
import { TemplatesService } from './templates.service.js';

@Controller('tenants/:tenantId/templates')
@UseGuards(ApiKeyGuard)
export class TemplatesController {
  constructor(private readonly templates: TemplatesService) {}

  @Get()
  async list(
    @Param(new ZodPipe(tenantParams)) { tenantId }: TenantParams,
  ): Promise<{ templates: TemplateBody[] }> {
    const templates = await this.templates.list(tenantId);

    return { templates: templates.map(toTemplateBody) };
  }

  @Get(':templateId')
  async get(
    @Param(new ZodPipe(templateParams)) params: TemplateParams,
  ): Promise<TemplateBody> {
    return toTemplateBody(await this.templates.get(params));
  }

  // 201, pending: Meta's review comes later, as a template.status event.
  @Post()
  async create(
    @Param(new ZodPipe(tenantParams)) { tenantId }: TenantParams,
    @Body(new ZodPipe(templateInput)) input: TemplateInput,
  ): Promise<TemplateBody> {
    return toTemplateBody(await this.templates.create(tenantId, input));
  }

  @Put(':templateId')
  async edit(
    @Param(new ZodPipe(templateParams)) params: TemplateParams,
    @Body(new ZodPipe(templateEdit)) input: TemplateEdit,
  ): Promise<TemplateBody> {
    return toTemplateBody(await this.templates.edit(params, input));
  }

  @Delete(':templateId')
  @HttpCode(204)
  async remove(
    @Param(new ZodPipe(templateParams)) params: TemplateParams,
  ): Promise<void> {
    await this.templates.remove(params);
  }
}
