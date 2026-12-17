import {
  BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Redis } from 'ioredis';
import type { Env } from '../config/env.js';
import { PRISMA } from '../database/database.module.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { QueueAccess } from '../queues/queues.module.js';
import { REDIS } from '../redis/redis.module.js';
import { TelegramApi } from './telegram-api.service.js';
import { TokenVault } from './token-vault.service.js';

// New bots are picked up this often (and at once on this pod when one is
// registered).
const DISCOVER_MS = 15_000;
// A pod that stops renewing its lock (killed, cut off) loses the bot after
// this: another pod's discovery then takes it.
const LOCK_MS = 30_000;
const ERROR_PAUSE_MS = 5_000;
const RESTART_MS = 1_000;

// Only the holder's value can extend or drop the lock.
const RENEW = `if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end`;
const RELEASE = `if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('del', KEYS[1]) else return 0 end`;

const lockKey = (senderId: string) => `telegram:poll:${senderId}`;

// Long-polls each Telegram bot for updates and queues them on the inbound
// queue, where they're processed like WhatsApp's webhook payloads. One loop
// per bot across every pod: a Redis lock, renewed by each iteration, keeps a
// second pod from polling the same bot (Telegram would refuse it anyway, with
// 409). Runs where the workers run (WORKERS_ENABLED).
//
// An update is queued (job id from its update_id, so twice is once) before
// the bot's offset moves past it, and the offset is what confirms it to
// Telegram: a crash in between polls it again, and the job id drops it.
@Injectable()
export class TelegramPoller
  implements OnApplicationBootstrap, BeforeApplicationShutdown
{
  private readonly log = new Logger(TelegramPoller.name);
  private readonly loops = new Map<string, Promise<void>>();
  private readonly stop = new AbortController();
  private readonly timeoutMs: number;
  private readonly enabled: boolean;
  private timer?: NodeJS.Timeout;

  constructor(
    config: ConfigService<Env, true>,
    @Inject(PRISMA) private readonly prisma: PrismaClient | null,
    @Inject(REDIS) private readonly redis: Redis | null,
    private readonly queues: QueueAccess,
    private readonly api: TelegramApi,
    private readonly vault: TokenVault,
  ) {
    this.timeoutMs = config.get('TELEGRAM_POLL_TIMEOUT', { infer: true });
    this.enabled =
      config.get('WORKERS_ENABLED', { infer: true }) &&
      prisma !== null &&
      redis !== null &&
      vault.configured;
  }

  onApplicationBootstrap(): void {
    if (!this.enabled) return;
    this.wake();
    this.timer = setInterval(() => this.wake(), DISCOVER_MS);
  }

  // Before the database and Redis close: the loops stop at once (their
  // fetches and pauses are aborted) and drop their locks.
  async beforeApplicationShutdown(): Promise<void> {
    clearInterval(this.timer);
    this.stop.abort();
    await Promise.all(this.loops.values());
  }

  // Starts a loop for every bot that has none anywhere.
  wake(): void {
    if (!this.enabled || this.stop.signal.aborted) return;
    void this.discover().catch((err: unknown) =>
      this.log.warn(`discovering bots failed: ${message(err)}`),
    );
  }

  private async discover(): Promise<void> {
    const bots = await this.prisma!.sender.findMany({
      where: { channel: 'telegram' },
      select: { id: true },
    });
    for (const { id } of bots) {
      if (this.loops.has(id)) continue;
      const holder = crypto.randomUUID();
      const taken = await this.redis!.set(
        lockKey(id),
        holder,
        'PX',
        LOCK_MS,
        'NX',
      );
      if (taken !== 'OK') continue;
      const loop = this.run(id, holder).finally(() => {
        this.loops.delete(id);
        // Its bot may have been replaced meanwhile (a new token, deleted and
        // registered again): look again soon rather than at the next round.
        setTimeout(() => this.wake(), RESTART_MS).unref();
      });
      this.loops.set(id, loop);
    }
  }

  private async run(senderId: string, holder: string): Promise<void> {
    const db = this.prisma!;
    try {
      while (!this.stop.signal.aborted) {
        // Read every time: a deleted bot stops, a new token is used.
        const sender = await db.sender.findUnique({ where: { id: senderId } });
        if (!sender?.botToken || !sender.botId) return;
        try {
          const updates = await this.api.getUpdates(
            this.vault.open(sender.botToken),
            Number(sender.updateOffset),
            this.timeoutMs,
            this.stop.signal,
          );
          if (updates.length > 0) {
            await this.queues.addBulk(
              'inbound',
              updates.map((update) => ({
                name: 'telegram',
                data: { channel: 'telegram' as const, senderId, update },
                opts: { jobId: `tg-${sender.botId}-${update.update_id}` },
              })),
            );
            const next = Math.max(...updates.map((u) => u.update_id)) + 1;
            await db.sender.updateMany({
              where: { id: senderId, updateOffset: { lt: next } },
              data: { updateOffset: next },
            });
          }
        } catch (err) {
          if (this.stop.signal.aborted) return;
          // Never the update or the token: ids only.
          this.log.warn(`polling bot ${senderId} failed: ${message(err)}`);
          await pause(ERROR_PAUSE_MS, this.stop.signal);
        }
        const renewed = await this.redis!.eval(
          RENEW,
          1,
          lockKey(senderId),
          holder,
          LOCK_MS,
        );
        if (renewed !== 1) return;
      }
    } catch (err) {
      this.log.warn(`polling bot ${senderId} stopped: ${message(err)}`);
    } finally {
      await this.redis!.eval(RELEASE, 1, lockKey(senderId), holder).catch(
        () => undefined,
      );
    }
  }
}

const message = (err: unknown) =>
  err instanceof Error ? err.message : String(err);

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}
