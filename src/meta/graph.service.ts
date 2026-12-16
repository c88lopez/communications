import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import { GraphError, graphErrorFrom } from './graph-error.js';
import {
  createTemplateRequest,
  type TemplateDefinition,
  templateComponents,
} from './payloads.js';

// Long enough for Meta on a bad day, short enough that a job in progress
// finishes within the shutdown budget (SHUTDOWN_TIMEOUT, 15s).
const TIMEOUT_MS = 10_000;

export type MetaTemplateStatus =
  | 'APPROVED'
  | 'PENDING'
  | 'REJECTED'
  | 'PAUSED'
  | 'DISABLED'
  | 'IN_APPEAL'
  | 'PENDING_DELETION'
  | 'DELETED'
  | 'LIMIT_EXCEEDED';

export interface MetaTemplate {
  id: string;
  status: MetaTemplateStatus;
  category?: string;
  rejected_reason?: string;
}

// The WhatsApp Cloud API (Meta's Graph API), with the one access token the
// service has. Every failure is a GraphError, transient or not.
@Injectable()
export class GraphService {
  private readonly baseUrl: string;
  private readonly token?: string;

  constructor(config: ConfigService<Env, true>) {
    this.baseUrl = config.get('META_GRAPH_URL', { infer: true });
    this.token = config.get('WHATSAPP_ACCESS_TOKEN', { infer: true });
  }

  get configured(): boolean {
    return this.token !== undefined;
  }

  // 503 for the API when there's no token: nothing could ever be sent.
  assertConfigured(): void {
    if (!this.configured) {
      throw new ServiceUnavailableException('WhatsApp is not configured');
    }
  }

  // Meta's id for the message (wamid...).
  async sendMessage(phoneNumberId: string, payload: object): Promise<string> {
    const res = await this.request<{ messages?: { id: string }[] }>(
      'POST',
      `/${phoneNumberId}/messages`,
      payload,
    );
    const id = res.messages?.[0]?.id;
    if (!id) throw new GraphError('no message id in the answer', 200);

    return id;
  }

  async createTemplate(
    wabaId: string,
    template: TemplateDefinition,
  ): Promise<MetaTemplate> {
    return this.request('POST', `/${wabaId}/message_templates`, {
      ...createTemplateRequest(template),
    });
  }

  // Meta allows changing an approved template's content (it's reviewed
  // again), but not its name, language or, mostly, its category.
  async editTemplate(
    metaId: string,
    template: Pick<TemplateDefinition, 'body' | 'examples' | 'buttons'>,
  ): Promise<void> {
    await this.request('POST', `/${metaId}`, {
      components: templateComponents(template),
    });
  }

  async deleteTemplate(
    wabaId: string,
    name: string,
    metaId: string,
  ): Promise<void> {
    const query = new URLSearchParams({ name, hsm_id: metaId });
    await this.request('DELETE', `/${wabaId}/message_templates?${query}`);
  }

  async getTemplate(metaId: string): Promise<MetaTemplate> {
    return this.request(
      'GET',
      `/${metaId}?fields=id,status,category,rejected_reason`,
    );
  }

  private async request<T>(
    method: string,
    path: string,
    body?: object,
  ): Promise<T> {
    if (!this.token) throw new GraphError('WhatsApp is not configured', 401);
    let res: Response;
    try {
      res = await fetch(this.baseUrl + path, {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      throw new GraphError(
        `Graph API unreachable: ${err instanceof Error ? err.message : String(err)}`,
        0,
      );
    }
    const json: unknown = await res.json().catch(() => null);
    if (!res.ok) throw graphErrorFrom(res.status, json);

    return json as T;
  }
}
