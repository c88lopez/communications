import { createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { verifySigned } from '../src/events/signing.js';
import type { ServiceEvent } from '../src/events/event.js';

export interface GraphCall {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}

type Reply = { status: number; body: object };

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);

  return Buffer.concat(chunks).toString('utf8');
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return `http://127.0.0.1:${port}`;
}

const close = (server: Server) =>
  new Promise<void>((resolve) => server.close(() => resolve()));

// The Graph API, as far as the service uses it. Every call is recorded;
// failNext makes the next calls on a path answer with an error.
export async function startFakeGraph() {
  const calls: GraphCall[] = [];
  const failures: { match: RegExp; reply: Reply }[] = [];
  let sent = 0;
  let templates = 0;

  const server = createServer((req, res) => {
    void readBody(req).then((raw) => {
      const path = (req.url ?? '').replace(/^\/v\d+\.\d+/, '');
      calls.push({
        method: req.method ?? '',
        path,
        body: raw ? (JSON.parse(raw) as Record<string, unknown>) : null,
      });
      const failure = failures.findIndex((f) => f.match.test(path));
      let reply: Reply;
      if (failure >= 0) {
        reply = failures.splice(failure, 1)[0]!.reply;
      } else if (req.method === 'POST' && /^\/\w+\/messages$/.test(path)) {
        reply = {
          status: 200,
          body: { messages: [{ id: `wamid.out.${++sent}` }] },
        };
      } else if (req.method === 'POST' && path.endsWith('/message_templates')) {
        reply = {
          status: 200,
          body: {
            id: `${9000 + ++templates}`,
            status: 'PENDING',
            category: 'UTILITY',
          },
        };
      } else if (req.method === 'GET') {
        reply = {
          status: 200,
          body: { id: path.slice(1).split('?')[0], status: 'APPROVED' },
        };
      } else {
        reply = { status: 200, body: { success: true } };
      }
      res.writeHead(reply.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply.body));
    });
  });
  const url = await listen(server);

  return {
    url: `${url}/v23.0`,
    calls,
    failNext(match: RegExp, status: number, body: object) {
      failures.push({ match, reply: { status, body } });
    },
    sends: () =>
      calls.filter(
        (c) => c.method === 'POST' && /^\/\w+\/messages$/.test(c.path),
      ),
    close: () => close(server),
  };
}

export interface TelegramCall {
  method: string;
  token: string;
  body: Record<string, unknown>;
}

// The Bot API, as far as the service uses it. A token is valid when its id
// part is in bots (getMe answers 401 otherwise). push() queues an update for
// getUpdates, which answers what's at or past its offset, and holds an empty
// poll briefly (not the 8 s Telegram would). failNext makes the next call of
// a method answer with an error.
export async function startFakeTelegram(bots: Record<string, string>) {
  const calls: TelegramCall[] = [];
  const updates: { update_id: number }[] = [];
  const failures: { method: string; reply: Reply }[] = [];
  let nextUpdateId = 500;
  let nextMessageId = 1000;

  const server = createServer((req, res) => {
    void readBody(req).then(async (raw) => {
      const [, token = '', method = ''] =
        /^\/bot([^/]+)\/(\w+)$/.exec(req.url ?? '') ?? [];
      const body = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
      calls.push({ method, token, body });
      const ok = (result: unknown): Reply => ({
        status: 200,
        body: { ok: true, result },
      });
      const botId = token.split(':')[0] ?? '';
      const failure = failures.findIndex((f) => f.method === method);
      let reply: Reply;
      if (failure >= 0) {
        reply = failures.splice(failure, 1)[0]!.reply;
      } else if (!(botId in bots)) {
        reply = {
          status: 401,
          body: { ok: false, error_code: 401, description: 'Unauthorized' },
        };
      } else if (method === 'getMe') {
        reply = ok({ id: Number(botId), is_bot: true, username: bots[botId] });
      } else if (method === 'getUpdates') {
        const offset = Number(body.offset ?? 0);
        const pending = () => updates.filter((u) => u.update_id >= offset);
        if (pending().length === 0) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        reply = ok(pending());
      } else if (method === 'sendMessage') {
        reply = ok({
          message_id: ++nextMessageId,
          date: Math.floor(Date.now() / 1000),
          chat: { id: Number(body.chat_id), type: 'private' },
          text: body.text,
        });
      } else {
        reply = ok(true);
      }
      res.writeHead(reply.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply.body));
    });
  });
  const url = await listen(server);

  return {
    url,
    calls,
    // Queues an update; returns its id.
    push(update: object): number {
      const id = ++nextUpdateId;
      updates.push({ update_id: id, ...update });

      return id;
    },
    failNext(method: string, status: number, description: string) {
      failures.push({
        method,
        reply: {
          status,
          body: { ok: false, error_code: status, description },
        },
      });
    },
    callsOf: (method: string) => calls.filter((c) => c.method === method),
    close: () => close(server),
  };
}

// padel-admin's events route: records the events whose signature checks out.
export async function startEventsReceiver(secret: string) {
  const events: ServiceEvent[] = [];
  let rejected = 0;
  const server = createServer((req, res) => {
    void readBody(req).then((raw) => {
      const ok = verifySigned(
        secret,
        raw,
        req.headers['x-communications-timestamp'] as string | undefined,
        req.headers['x-communications-signature'] as string | undefined,
      );
      if (ok) events.push(JSON.parse(raw) as ServiceEvent);
      else rejected++;
      res.writeHead(ok ? 204 : 401).end();
    });
  });
  const url = await listen(server);

  return {
    url: `${url}/api/communications/events`,
    events,
    rejected: () => rejected,
    close: () => close(server),
  };
}

// What Meta would sign the webhook body with.
export function metaSignature(body: string, appSecret: string): string {
  return 'sha256=' + createHmac('sha256', appSecret).update(body).digest('hex');
}

// Polls until check returns something, or fails after the timeout.
export async function eventually<T>(
  check: () =>
    Promise<T | undefined | null | false> | T | undefined | null | false,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
