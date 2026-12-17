import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import { parseUpdates, type TelegramUpdate } from './telegram.js';
import { TelegramError, telegramErrorFrom } from './telegram-error.js';

// Like the Graph API's: long enough for a bad day, short enough for the
// shutdown budget. getUpdates adds its own long-poll wait.
const TIMEOUT_MS = 10_000;

interface Answer<T> {
  ok: boolean;
  result?: T;
}

// The Bot API: every method is a POST to /bot<token>/<method> with a JSON
// body. The token is in the URL, so URLs are never logged; every failure is
// a TelegramError carrying Telegram's description only.
@Injectable()
export class TelegramApi {
  private readonly baseUrl: string;

  constructor(config: ConfigService<Env, true>) {
    this.baseUrl = config.get('TELEGRAM_API_URL', { infer: true });
  }

  getMe(token: string): Promise<{ id: number; username: string }> {
    return this.call(token, 'getMe', {});
  }

  // Polling and a webhook exclude each other: a bot registered here is
  // polled, so any webhook it had is removed.
  async deleteWebhook(token: string): Promise<void> {
    await this.call(token, 'deleteWebhook', { drop_pending_updates: false });
  }

  // Updates from offset on; calling with an offset confirms the ones below
  // it, which Telegram then forgets.
  async getUpdates(
    token: string,
    offset: number,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<TelegramUpdate[]> {
    const result = await this.call<unknown>(
      token,
      'getUpdates',
      {
        offset,
        timeout: Math.floor(timeoutMs / 1000),
        allowed_updates: ['message', 'callback_query'],
      },
      { timeoutMs: TIMEOUT_MS + timeoutMs, signal },
    );

    return parseUpdates(result);
  }

  // The sent message's id.
  async sendMessage(
    token: string,
    body: Record<string, unknown>,
  ): Promise<number> {
    const message = await this.call<{ message_id?: number }>(
      token,
      'sendMessage',
      body,
    );
    if (typeof message.message_id !== 'number') {
      throw new TelegramError('no message id in the answer', 200);
    }

    return message.message_id;
  }

  async answerCallbackQuery(token: string, queryId: string): Promise<void> {
    await this.call(token, 'answerCallbackQuery', {
      callback_query_id: queryId,
    });
  }

  private async call<T>(
    token: string,
    method: string,
    body: object,
    opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<T> {
    const timeout = AbortSignal.timeout(opts.timeoutMs ?? TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout,
      });
    } catch (err) {
      // Not the error's message: undici's can include the URL, token and all.
      throw new TelegramError(
        `Bot API unreachable${err instanceof Error ? ` (${err.name})` : ''}`,
        0,
      );
    }
    const json = (await res.json().catch(() => null)) as Answer<T> | null;
    if (!res.ok || !json?.ok || json.result === undefined) {
      throw telegramErrorFrom(res.status, json);
    }

    return json.result;
  }
}
