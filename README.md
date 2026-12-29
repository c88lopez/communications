# communications

A channel gateway for WhatsApp, on the [WhatsApp Cloud API](https://developers.facebook.com/docs/whatsapp/cloud-api), and Telegram, on the [Bot API](https://core.telegram.org/bots/api). It sends messages and templates, receives Meta's webhook and polls the Telegram bots, keeps a log of every message for 12 months, and tells its client what happened through signed events. Its client is [padel-admin](https://github.com/c88lopez/padel-admin), which decides what to send and to whom. This service knows nothing about padel.

It's a NestJS service on Postgres and Redis, with BullMQ queues. It runs in the Docker Desktop cluster next to importer, deny-list and padel-admin, and deploys the same way. The design is in the workspace's `communications.plan.md`.

```
padel-admin ──API_KEY──▶ API ──▶ outbound queue ──▶ Meta Graph API / Telegram Bot API
     ▲                                                   │
     └── signed events ◀── events queue ◀── inbound queue ◀── webhook ◀── Meta
                                                 ▲
                                                 └── poller ◀── getUpdates ◀── Telegram
```

## Concepts

- **Tenant**: an opaque id the client chooses. For padel-admin, it's an organization. Every sender, template and message belongs to one, and every API path starts with `/tenants/:tenantId`.
- **Channel**: `whatsapp` or `telegram`. Every sender and message has one; a sender keeps its channel.
- **Sender**: one WhatsApp number or one Telegram bot, registered under an id the client chooses. Meta's `phoneNumberId` is how the webhook finds a number. A template is usable on every number of its WABA. A bot is registered with its token, which the service checks with Telegram's `getMe` and stores encrypted (AES-256-GCM, `SENDER_TOKEN_KEY`); the API never returns it.
- **Contact**: the other side of a message, `contactId`. On WhatsApp it's a phone's digits, country code first (`5491112345678`); on Telegram it's the private chat's id. A Telegram bot can't write to anyone first: the customer has to start it, and the client learns the chat id from that first message.
- **Template**: submitted to Meta, then reviewed. It's `pending` until Meta approves or rejects it, and Meta can later pause or disable it. Only approved templates can be sent.
- **Message**: outbound messages go `queued` → `sent` → `delivered` → `read`, or end as `failed` (Telegram reports no delivery or reads, so its messages stop at `sent`). Inbound messages are `received`. The client attaches `metadata` (any JSON object up to 4 KB); it's returned as given, can be filtered on, and travels with the message's events.
- **The 24-hour window** (WhatsApp only): free text can only go to someone who wrote to the sender in the last 24 hours. Outside that window, only templates can be sent. Telegram has no window and no templates: text, with inline buttons if wanted, goes any time.

## API

Every tenant endpoint needs `Authorization: Bearer $API_KEY` and answers 503 while `API_KEY` is unset. Bodies are JSON validated with zod: anything invalid gets a 400 with zod's `issues`. A `to` is checked against the sender's channel: a phone number can be written any way, and only its digits are kept, country code first (`5491112345678`); a Telegram chat id is digits.

| Method and path                                               | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PUT /tenants/:t/senders/:id`                                 | Registers or replaces a sender. A number: `{channel?: "whatsapp", phoneNumberId, wabaId, displayPhone, label?}` (no `channel` means WhatsApp). A bot: `{channel: "telegram", botToken, label?}`; 400 when Telegram refuses the token, 503 while `SENDER_TOKEN_KEY` is unset. 201 new, 200 replaced, 409 when the id, the number or the bot belongs to another tenant or sender, or the sender was on the other channel.                                                                                                                                                                                                                       |
| `GET /tenants/:t/senders`                                     | The tenant's senders, with `channel` and `botUsername`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `DELETE /tenants/:t/senders/:id`                              | 204, or 409 while it has messages.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `POST /tenants/:t/templates`                                  | Submits a template: `{wabaId, name, language, category: "marketing"\|"utility", body, examples, buttons}`. The body uses `{{1}}`, `{{2}}`, …, with one example per variable. `buttons` are quick-reply labels. 201 `pending`; Meta's review arrives as a `template.status` event. 409 when the name is taken in that language.                                                                                                                                                                                                                                                                                                                |
| `GET /tenants/:t/templates[/:id]`                             | Templates with their `status` and `rejectionReason`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `PUT /tenants/:t/templates/:id`                               | New content (`{category, body, examples, buttons}`), submitted again and back to `pending`. The category can't change once Meta has the template.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `DELETE /tenants/:t/templates/:id`                            | Deletes the template here at once and in Meta through the queue. Messages already sent with it keep their text.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `POST /tenants/:t/messages`                                   | Sends one message: `{senderId, to, metadata?, idempotencyKey?, template: {id, variables, buttonPayloads?} \| text, buttons?}`. `template` is WhatsApp's; `buttons` (`[{label, payload}]`, up to 10, a payload at most 64 bytes) are Telegram's, and so is `requestContact` (a label): instead of buttons, a one-time keyboard button that shares the customer's own phone, which arrives as a `contact` message. 201 with the queued message. A key that was already used returns that message with 200, and nothing is sent twice. 409 for a template that isn't approved or lives on another WABA, or for WhatsApp text outside the window. |
| `POST /tenants/:t/messages/batch`                             | A broadcast, up to 1000 recipients, each with its own key. On WhatsApp one template: `{senderId, templateId, recipients: [{to, variables, buttonPayloads?, metadata?, idempotencyKey}]}`. On Telegram each recipient's text: `{senderId, recipients: [{to, text, buttons?, metadata?, idempotencyKey}]}`. 200 with every recipient's message, in order.                                                                                                                                                                                                                                                                                       |
| `GET /tenants/:t/messages`                                    | The log, newest first, 50 per page (`limit` up to 200, then `cursor=<nextCursor>`). Filters: `senderId`, `contact=<channel>:<id>` (repeatable, up to 20: one person on every channel, `?contact=whatsapp:5491112345678&contact=telegram:42`), `contactPhone` (the same as `contact=whatsapp:<digits>`), `direction`, and `metadata.<key>=<value>`, matched as strings (`?metadata.customerId=c1`).                                                                                                                                                                                                                                            |
| `GET /tenants/:t/conversations`                               | One row per sender and contact, the most recent first: `channel`, `contactId`, the last message, the contact's name and the window (always open on Telegram). Filter with `senderId`; page with `before=<nextBefore>`.                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `GET /tenants/:t/conversations/:senderId/:contactId/messages` | One conversation's messages, like the log.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `GET /tenants/:t/contacts/daily?from=&to=&timeZone=`          | How many different contacts have messages per calendar day in `timeZone` (an IANA name), `from` and `to` (`YYYY-MM-DD`, at most 366 days) included: `{total, days: [{date, count}]}`, oldest first, without the days that had none. `total` counts each contact once in the whole range, so it isn't the days' sum. Filter with `direction` (`in`: who wrote).                                                                                                                                                                                                                                                                                |
| `GET /tenants/:t/contacts/:contactId/window?senderId=`        | `{open, expiresAt}`; on Telegram always `{open: true, expiresAt: null}`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `GET /webhooks/whatsapp`                                      | Meta's handshake: echoes `hub.challenge` when `hub.verify_token` is `WHATSAPP_VERIFY_TOKEN`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `POST /webhooks/whatsapp`                                     | Meta's webhook. Checks `X-Hub-Signature-256` against `WHATSAPP_APP_SECRET`, queues the payload and answers 200. 401 for a bad signature.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `GET /healthz`, `GET /readyz`                                 | Liveness, and readiness (Postgres and Redis, both critical by default).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `GET /metrics` on `METRICS_PORT`                              | Prometheus. This port isn't part of the Service.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

In the cluster: `http://homelab.home.arpa:30085`, and inside it `http://communications.communications.svc.cluster.local`.

## Events

Events are POSTed to `EVENTS_URL` as JSON, signed with `EVENTS_SECRET`:

```
X-Communications-Timestamp: <unix seconds>
X-Communications-Signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<body>">
```

The receiver should check the signature in constant time and refuse timestamps more than 5 minutes off. `src/events/signing.ts` (`verifySigned`) is the reference implementation. Any answer other than 2xx is retried with backoff: 10 attempts over about 40 minutes. Each event has an `id` that stays the same across redeliveries, so the receiver can drop duplicates.

| `type`             | `data`                                                                                                                                                                                                                        |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `message.received` | `message`, plus `replyTo: {messageId, metadata}` when it answers one of the service's messages. For a quick reply (or a Telegram button press) that's the message it came on, so the client knows which reservation is meant. |
| `message.status`   | `{messageId, status: sent\|delivered\|read\|failed, error, metadata}`. Statuses only move forward; one that arrives out of order is dropped.                                                                                  |
| `template.status`  | `{templateId, status, category, rejectionReason}`, sent when Meta approves, rejects, pauses, disables or recategorizes a template.                                                                                            |

A message has `channel` and `contactId`; `contactPhone` repeats `contactId` on WhatsApp and is null on Telegram (it's the field from before Telegram, kept until padel-admin reads `contactId`). On Telegram, inbound messages are:

- `text`: what the customer wrote. Starting the bot through a link `https://t.me/<bot>?start=<payload>` arrives as the text `/start <payload>`.
- `button_reply`: an inline button pressed. `buttonPayload` is its payload, `body` its label, and `replyTo` the message it was on.
- `contact`: the customer shared their own phone (Telegram's "share contact" with their own number); `body` is its digits. A contact card of someone else is `unsupported`.
- `unsupported`: anything else (photos, stickers...), with an empty body. Group chats are ignored.

A Telegram message that fails with an error starting with `Forbidden:` means the customer blocked the bot, or never started it.

When `EVENTS_URL` or `EVENTS_SECRET` is unset, events wait in their queue and are delivered once both are set.

## Queues

All queues are BullMQ on Redis, with key prefix `communications`. Workers run in every pod unless `WORKERS_ENABLED=false`.

| Queue         | Jobs                                                                                                                                                                                                                                                                                           |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `outbound`    | Sends one message. The job id is the message id, so a message is never queued twice. Up to 5 attempts with exponential backoff. A permanent Meta error (bad number, unapproved template, closed window) fails the message at once. Rate-limited to `OUTBOUND_RATE_PER_SECOND` across all pods. |
| `inbound`     | Applies one webhook payload (messages, statuses and template reviews) or one Telegram update. Every step is idempotent, since Meta may deliver the same payload twice and an update may be polled twice.                                                                                       |
| `events`      | Delivers one event to padel-admin.                                                                                                                                                                                                                                                             |
| `templates`   | Submits, edits and deletes templates in Meta. An hourly job asks Meta about templates still pending after 10 minutes, in case a webhook was missed.                                                                                                                                            |
| `maintenance` | Daily at 04:00, deletes messages older than `MESSAGE_RETENTION_DAYS`. Every 5 minutes, queues again any message still `queued` after 2 minutes; that happens when Redis failed right after the message was saved.                                                                              |

Neither Meta nor Telegram has an idempotency key. If a pod dies after a message was accepted but before it's marked sent, the retry sends it again.

Telegram bots are polled, not called back, so no public URL is needed. Where the workers run, every bot gets one long-poll loop (`getUpdates`, waiting up to `TELEGRAM_POLL_TIMEOUT`), across all pods: a Redis lock (`communications:telegram:poll:<sender>`, 30 s, renewed by each poll) keeps a second pod off it. Pods look for bots without a loop every 15 s, and at once when one is registered. Each update is queued on `inbound` (job id from the bot and the update's id) before the bot's offset moves past it, so one polled twice is applied once. A 429 (Telegram's flood control) is retried like Meta's throttling; the outbound rate limit, 20 a second, is under both channels' limits.

Logs never contain message text or phone numbers, only ids.

## Configuration

Validated at startup (`src/config/env.ts`). An invalid value stops the pod and lists every problem.

| Variable                                                                         | Default                            |                                                                                                                                                       |
| -------------------------------------------------------------------------------- | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`, `METRICS_PORT`                                                           | `3000`, `9464`                     |                                                                                                                                                       |
| `DATABASE_URL`                                                                   | unset                              | Postgres, through PgBouncer in the cluster.                                                                                                           |
| `DB_POOL_MAX`                                                                    | `5`                                |                                                                                                                                                       |
| `REDIS_URL`                                                                      | unset                              | Redis. DB 4 in the cluster, 5 for tests, 6 for `make run`. The queues need `maxmemory-policy noeviction` (the platform's Redis has it).               |
| `CRITICAL_DEPENDENCIES`                                                          | `postgres,redis`                   |                                                                                                                                                       |
| `API_KEY`                                                                        | unset                              | Bearer token for the tenants API. Unset means 503.                                                                                                    |
| `EVENTS_URL`, `EVENTS_SECRET`                                                    | unset                              | Where events go, and the key they're signed with.                                                                                                     |
| `WHATSAPP_ACCESS_TOKEN`                                                          | unset                              | Meta system user's token. Unset: sending answers 503.                                                                                                 |
| `WHATSAPP_APP_SECRET`                                                            | unset                              | The Meta app's secret, used to check the webhook's signature.                                                                                         |
| `WHATSAPP_VERIFY_TOKEN`                                                          | unset                              | Any string you choose, also entered in Meta for the handshake.                                                                                        |
| `META_GRAPH_URL`                                                                 | `https://graph.facebook.com/v23.0` |                                                                                                                                                       |
| `SENDER_TOKEN_KEY`                                                               | unset                              | 32 bytes, base64: encrypts the bots' tokens. Unset: bots can't be registered, sent on or polled. Never change it: stored tokens would no longer open. |
| `TELEGRAM_API_URL`                                                               | `https://api.telegram.org`         |                                                                                                                                                       |
| `TELEGRAM_POLL_TIMEOUT`                                                          | `8s`                               | One `getUpdates`' wait. Shutdown waits for a poll in progress, so it must fit `SHUTDOWN_TIMEOUT`.                                                     |
| `OUTBOUND_RATE_PER_SECOND`                                                       | `20`                               |                                                                                                                                                       |
| `MESSAGE_RETENTION_DAYS`                                                         | `365`                              |                                                                                                                                                       |
| `WORKERS_ENABLED`                                                                | `true`                             |                                                                                                                                                       |
| `OTEL_EXPORTER_OTLP_ENDPOINT`, `SHUTDOWN_TIMEOUT`, `SHUTDOWN_DRAIN`, `LOG_LEVEL` |                                    | As in deny-list.                                                                                                                                      |

## Setting up WhatsApp (Meta)

For testing, use your own Meta Business account and number. Meta charges for templates it delivers, to the account's payment method.

1. In [Meta for Developers](https://developers.facebook.com/apps), create an app of type **Business** and add the **WhatsApp** product. **WhatsApp → API Setup** shows the **WhatsApp Business Account ID** (WABA) and each number's **Phone number ID**. To use your own number instead of Meta's test number, add it there, verify it by SMS, and register it with a PIN as Meta asks.
2. Create a token that doesn't expire. In **Business Settings → Users → System users**, add an admin system user and assign it the app and the WABA with full control. Then **Generate new token** with `whatsapp_business_messaging` and `whatsapp_business_management`.
3. Find the **app secret** in **App settings → Basic**. Choose a **verify token**, any random string (`openssl rand -hex 16`).
4. Store the three as a Secret, never in Git, then build the service's Secret from it:

   ```sh
   kubectl -n data create secret generic communications-whatsapp \
     --from-literal=WHATSAPP_ACCESS_TOKEN='<token>' \
     --from-literal=WHATSAPP_APP_SECRET='<app secret>' \
     --from-literal=WHATSAPP_VERIFY_TOKEN='<verify token>'
   make secrets && make restart
   ```

5. Expose the webhook (next section), and in **WhatsApp → Configuration** set the **Callback URL** to `https://<forward>/webhooks/whatsapp` and the **Verify token**. Meta calls the handshake when you save. Then subscribe to the webhook fields `messages`, `message_template_status_update` and `template_category_update`.
6. Register the number as a sender. padel-admin does this through its platform API; by hand:

   ```sh
   curl -X PUT http://homelab.home.arpa:30085/tenants/<organization id>/senders/<sender id> \
     -H "Authorization: Bearer $(kubectl -n data get secret communications-keys -o jsonpath='{.data.API_KEY}' | base64 -d)" \
     -H 'Content-Type: application/json' \
     -d '{"phoneNumberId":"<phone number id>","wabaId":"<WABA id>","displayPhone":"+54 9 11 …"}'
   ```

### The webhook through a VS Code forwarded port

Meta has to reach the webhook over public HTTPS. For testing, a VS Code forwarded port does this:

1. In VS Code's **Ports** panel, choose **Forward a Port** and enter `homelab.home.arpa:30085`. Use `localhost:3005` instead when you run the service with `make run`.
2. Right-click the port and set **Port Visibility → Public**. With Private, visitors have to sign in to GitHub, which Meta can't do.
3. The forwarded address looks like `https://<id>-30085.<region>.devtunnels.ms`. Enter it plus `/webhooks/whatsapp` in Meta.

The forward only lives while VS Code keeps it open. Meta retries for a while, and what it delivers late is still processed. If the forward is recreated with a new address, enter the new URL in Meta. The forward exposes only this service, never padel-admin, and only `/webhooks/whatsapp` works without the API key. For real use, a stable host (a Cloudflare Tunnel in the platform repo) replaces it, and only the URL in Meta changes.

## Setting up Telegram

1. In Telegram, talk to [@BotFather](https://t.me/BotFather): `/newbot`, then a name and a username ending in `bot`. It answers with the bot's token.
2. Register the bot with the token (padel-admin does it through its platform API): `PUT /tenants/<org>/senders/<id>` with `{"channel": "telegram", "botToken": "<token>"}`. The service checks it with `getMe`, removes any webhook the bot had, and starts polling it.
3. Start the bot from your own Telegram and write to it: the message arrives as a `message.received` event.

`make secrets` creates `SENDER_TOKEN_KEY` once, in the `communications-sender-key` Secret of the `data` namespace.

## Development

Node 24. Postgres and Redis are the cluster's, reached through port-forwards; see the comments in the Makefile.

```sh
npm ci
make dev-setup      # once: the communications_dev and communications_test databases
make -C .. tunnel   # the workspace's tunnel, in its own terminal
make test           # unit + e2e; the e2e tests use the cluster's test database, Redis DB 5, a fake Graph API and a fake events receiver
make run            # migrates communications_dev, then :3005 (metrics :9468) on it and Redis DB 6, events to padel-admin's make run
```

## Database and migrations

Prisma, as in deny-list: `prisma/schema.prisma`, then `make migration NAME=…` to create a migration, and the `communications-migrate` Job (an Argo CD PreSync hook) applies migrations before each deploy. Messages are filtered on `metadata` by containment (`@>`), which a GIN index serves.

## Deploy

Argo CD deploys `k8s/` from `main`; the Application lives in the [platform](https://github.com/c88lopez/platform) repo. Every merge to `main` that changes code is a release: CI bumps the patch version (the minor with the `release:minor` label) and pushes `ghcr.io/c88lopez/communications:x.y.z`. Argo CD Image Updater then commits the new tag to `k8s/kustomization.yaml`. Secrets aren't in Git: `make secrets` creates `communications-deps` from the `data` namespace's `communications-postgres-role`, `redis-secret`, `communications-keys` (shared with padel-admin, created by `make keys`) and `communications-whatsapp`.
