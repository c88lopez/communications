# CLAUDE.md

A NestJS service (REST, strict TypeScript, ESM) on Postgres and Redis: a channel gateway (WhatsApp's Cloud API and Telegram's Bot API) with BullMQ queues, used by padel-admin. README.md is the reference for the API, events, queues, env vars and the Meta setup; the workspace's `communications.plan.md` holds the design decisions.

## Commands

There are no local copies of Postgres or Redis. Local runs and tests use the cluster's, through port-forwards, with credentials read from Secrets in the `data` namespace by the Makefile (so `kubectl` must point at the `docker-desktop` context, and `jq` must be installed).

```sh
make dev-setup     # once: the communications_dev and communications_test databases in the cluster
make -C .. tunnel  # the workspace's tunnel; keep it running in its own terminal: Postgres :5433, Redis :6380
make test          # unit tests, then e2e against communications_test and Redis DB 5
make cover         # the same with coverage, in coverage/unit and coverage/e2e
make run           # migrates communications_dev, then :3005 (metrics :9468) on it and Redis DB 6
make migration NAME=x  # after changing prisma/schema.prisma: a new migration from the diff
npm run lint       # oxlint, type-aware; CI runs it
npm run typecheck  # tsc --noEmit
npm run format     # prettier; CI runs format:check
```

- e2e tests that need Postgres and Redis **skip** when `TEST_DATABASE_URL` / `TEST_REDIS_URL` are unset, so a plain `npm run test:e2e` passes while skipping them. Use `make test`. They run the real app with its workers against a fake Graph API and a fake events receiver (`test/fakes.ts`), one file at a time (they share the test database and Redis DB). An app started in a test that isn't about the queues gets `WORKERS_ENABLED: 'false'`, so it can't take another file's jobs.
- `make run` uses `communications_dev` and Redis DB 6, never the real `communications` database or Redis DB 4: a bot registered there would be polled by the cluster, whose events go to the deployed padel-admin. Register a separate bot for development (Telegram gives a bot's updates to one poller). The real database is migrated only by the cluster's migrate Job.
- The e2e `globalSetup` (`test/migrate.ts`) runs `prisma migrate deploy` on the test database first.
- CI (`.github/workflows/build.yml`) runs lint, format check, typecheck and the tests with coverage against throwaway containers, then builds the image, starts it and waits for `/healthz` before pushing it. Every PR runs it; on `main`, commits touching only `k8s/` or `*.md` skip it. Its `test` job is a required check on `main`.

## Conventions

- ESM: relative imports end in `.js`, and there's no `__dirname` (use `import.meta.dirname`).
- Tests are Vitest: `vi.fn()`, not `jest.fn()`. Unit tests are `src/**/*.spec.ts`, e2e tests `test/**/*.e2e-spec.ts`.
- Config comes from `ConfigService<Env, true>` with `{ infer: true }`. A new variable goes in the zod schema in `src/config/env.ts` first; `get()` never sees raw `process.env`.
- Redis: the `REDIS` client (`src/redis/redis.module.ts`, prefix `communications:`) serves `/readyz` and the Telegram poller's locks. The queues are BullMQ's, with prefix `communications` and their own connections (`src/queues/`). BullMQ needs Redis's `maxmemory-policy noeviction`, which the platform's Redis has: an evicted key would lose a job or a lock.
- Queues: add jobs through `QueueAccess` (503 when Redis is missing or down), with a deterministic `jobId` when adding twice must do nothing (an outbound message's id, an event's id). BullMQ refuses `:` in job ids. Processors are idempotent: a job can run again after a crash or a retry. A transient Meta failure (`GraphError.transient`) is rethrown for the queue's backoff; a permanent one, or the last attempt's, is recorded and thrown as `UnrecoverableError`.
- Events go out through `EventsService.emit` before the change they report is written, so a failure between the two is retried with the event already queued (its id makes the second emit a no-op).
- Logs never carry message text, phone numbers, chat ids or bot tokens: ids only. A bot token is in the Bot API's URL, so never log a URL or a fetch error's message there (`telegram-api.service.ts`).
- In the cluster, Postgres is reached through PgBouncer in transaction mode, so code can't rely on session state: no session advisory locks, `LISTEN/NOTIFY`, `SET` outside a transaction, or temp tables. Keep such state inside one transaction (`SET LOCAL`, `pg_advisory_xact_lock`). Migrations use `MIGRATE_DATABASE_URL`, which goes straight to Postgres.
- Prisma: the schema (`prisma/schema.prisma`) comes first, and each change gets a migration (`make migration`); never edit an applied one. The client is generated into `src/generated/prisma` (gitignored, by `npm ci`'s postinstall; rerun `npm run postinstall` after a schema change) and imported from `../generated/prisma/client.js`. Lint, format and coverage skip it.
- Prisma packages are pinned to an exact 7.x: npm's `latest` for `prisma` is an 8.0 RC. `prisma` is a runtime dependency because the migrate Job runs the CLI from the image.
- Postgres and Redis are optional at runtime: their providers are `null` when the URL is unset. Code that uses them handles that.
- The NestJS version here is likely newer than what you know: https://docs.nestjs.com/llms.txt indexes its docs.

## Definition of done

A change isn't done until all of these pass, and the results are reported (with output if anything fails):

1. `npm run lint`, `npm run format:check` and `npm run typecheck` are clean.
2. `make test` passes with `make tunnel` running, so the Postgres and Redis e2e tests actually run instead of skipping. If the tunnel or cluster isn't reachable, say so instead of reporting a plain `npm test` as passing.

## Changes reach main through PRs

`main` is protected by a ruleset: PRs only (squash or rebase), the CI `test` check required, no force-push. Work on a branch and open a PR with `gh pr create`. The only direct pushes are Image Updater's `newTag` commits, through its deploy key.

## Architecture

- `src/main.ts` boots Nest; `src/tracing.ts` runs before it (`node --import`), and `src/app.ts` is the setup shared with the e2e tests.
- `src/health/`: `/healthz` and `/readyz`. The readiness logic is the pure `evaluate()` in `readiness.ts`; `CRITICAL_DEPENDENCIES` decides which failures make the pod not ready.
- `src/metrics/`: prom-client registry, the request histogram middleware, and the metrics server on its own port.
- `src/database/`: the `PG_POOL` pg pool and the `PRISMA` client on top of it (`PrismaPg`), both `null` without `DATABASE_URL`.
- `src/meta/`: the Graph API: `payloads.ts` (pure: template and message requests, `{{n}}` variables), `graph-error.ts` (transient or permanent), `graph.service.ts` (the HTTP client).
- `src/telegram/`: the Bot API. `telegram.ts` is pure (ids, update parsing, `sendMessage`'s body), `token-crypto.ts` seals tokens (pure), `token-vault.service.ts` applies `SENDER_TOKEN_KEY`, `telegram-api.service.ts` is the HTTP client, and `poller.service.ts` long-polls each bot under a Redis lock and queues its updates on `inbound`.
- `src/webhook/`: Meta's webhook. `webhook.ts` is pure (signature check, payload parsing); the controller checks and queues, `inbound.processor.ts` applies (Telegram's updates too).
- `src/senders/`, `src/templates/`, `src/messages/`: the tenants API (guarded by `ApiKeyGuard`, `src/auth/`), each with a `*.dto.ts` of zod schemas (`ZodPipe`, `src/common/`). `messages/message.ts` holds the pure rules (status order, the 24-hour window, cursors). Processors live next to their service (`outbound`, `maintenance`, `templates`).
- `src/events/`: the events sent to padel-admin (`event.ts`), their signature (`signing.ts`, pure) and delivery.
- `src/queues/`: queue names, job types and options (`queues.ts`), the Queue instances (`QUEUES`, null without Redis) and `QueueAccess`. `src/workers/` starts the workers and the scheduled jobs in `onApplicationBootstrap`, and closes them in `beforeApplicationShutdown`, while Postgres is still open.
- `src/lifecycle/shutdown.service.ts`: the SIGTERM sequence and its time budget. Modules close their own clients in `onApplicationShutdown`, which Nest runs after the HTTP server has closed.

## Deploy and release

Argo CD deploys `k8s/` from `main`. Releasing, rolling back, Secrets and the Postgres connection budget are in the `deploy-release` skill (`.claude/skills/deploy-release/SKILL.md`).
