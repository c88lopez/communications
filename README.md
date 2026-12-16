# communications

A channel gateway for WhatsApp, on the [WhatsApp Cloud API](https://developers.facebook.com/docs/whatsapp/cloud-api). It sends messages and templates, receives Meta's webhook, keeps a log of every message for 12 months, and tells its client what happened through signed events. Its client is [padel-admin](https://github.com/c88lopez/padel-admin), which decides what to send and to whom. This service knows nothing about padel.

It's a NestJS service on Postgres and Redis, with BullMQ queues. It runs in the Docker Desktop cluster next to importer, deny-list and padel-admin, and deploys the same way. The design is in the workspace's `communications.plan.md`.

```
padel-admin ──API_KEY──▶ API ──▶ outbound queue ──▶ Meta Graph API
     ▲                                                   │
     └── signed events ◀── events queue ◀── inbound queue ◀── webhook ◀── Meta
```

## Concepts

- **Tenant**: an opaque id the client chooses. For padel-admin, it's an organization. Every sender, template and message belongs to one, and every API path starts with `/tenants/:tenantId`.
- **Sender**: one WhatsApp number, registered under an id the client chooses. Meta's `phoneNumberId` is how the webhook finds it. A template is usable on every number of its WABA.
- **Template**: submitted to Meta, then reviewed. It's `pending` until Meta approves or rejects it, and Meta can later pause or disable it. Only approved templates can be sent.
- **Message**: outbound messages go `queued` → `sent` → `delivered` → `read`, or end as `failed`. Inbound messages are `received`. The client attaches `metadata` (any JSON object up to 4 KB); it's returned as given, can be filtered on, and travels with the message's events.
- **The 24-hour window**: free text can only go to someone who wrote to the sender in the last 24 hours. Outside that window, only templates can be sent.

## API

Every tenant endpoint needs `Authorization: Bearer $API_KEY` and answers 503 while `API_KEY` is unset. Bodies are JSON validated with zod: anything invalid gets a 400 with zod's `issues`. Phone numbers can be written any way; only their digits are kept, country code first (`5491112345678`).

| Method and path                                    | What                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PUT /tenants/:t/senders/:id`                      | Registers or replaces a number: `{phoneNumberId, wabaId, displayPhone, label?}`. 201 new, 200 replaced, 409 when the id or the number belongs to another tenant or sender.                                                                                                                                                               |
| `GET /tenants/:t/senders`                          | The tenant's numbers.                                                                                                                                                                                                                                                                                                                    |
| `DELETE /tenants/:t/senders/:id`                   | 204, or 409 while it has messages.                                                                                                                                                                                                                                                                                                       |
| `POST /tenants/:t/templates`                       | Submits a template: `{wabaId, name, language, category: "marketing"\|"utility", body, examples, buttons}`. The body uses `{{1}}`, `{{2}}`, …, with one example per variable. `buttons` are quick-reply labels. 201 `pending`; Meta's review arrives as a `template.status` event. 409 when the name is taken in that language.           |
| `GET /tenants/:t/templates[/:id]`                  | Templates with their `status` and `rejectionReason`.                                                                                                                                                                                                                                                                                     |
| `PUT /tenants/:t/templates/:id`                    | New content (`{category, body, examples, buttons}`), submitted again and back to `pending`. The category can't change once Meta has the template.                                                                                                                                                                                        |
| `DELETE /tenants/:t/templates/:id`                 | Deletes the template here at once and in Meta through the queue. Messages already sent with it keep their text.                                                                                                                                                                                                                          |
| `POST /tenants/:t/messages`                        | Sends one message: `{senderId, to, metadata?, idempotencyKey?, template: {id, variables, buttonPayloads?} \| text}`. 201 with the queued message. A key that was already used returns that message with 200, and nothing is sent twice. 409 for a template that isn't approved or lives on another WABA, or for text outside the window. |
| `POST /tenants/:t/messages/batch`                  | A broadcast: `{senderId, templateId, recipients: [{to, variables, buttonPayloads?, metadata?, idempotencyKey}]}`, up to 1000 recipients, each with its own key. 200 with every recipient's message, in order.                                                                                                                            |
| `GET /tenants/:t/messages`                         | The log, newest first, 50 per page (`limit` up to 200, then `cursor=<nextCursor>`). Filters: `senderId`, `contactPhone`, `direction`, and `metadata.<key>=<value>`, matched as strings (`?metadata.customerId=c1`).                                                                                                                      |
| `GET /tenants/:t/conversations`                    | One row per sender and contact, the most recent first: the last message, the contact's WhatsApp name and the window. Filter with `senderId`; page with `before=<nextBefore>`.                                                                                                                                                            |
| `GET /tenants/:t/conversations/:phone/messages`    | One contact's messages, like the log.                                                                                                                                                                                                                                                                                                    |
| `GET /tenants/:t/contacts/:phone/window?senderId=` | `{open, expiresAt}`.                                                                                                                                                                                                                                                                                                                     |
| `GET /webhooks/whatsapp`                           | Meta's handshake: echoes `hub.challenge` when `hub.verify_token` is `WHATSAPP_VERIFY_TOKEN`.                                                                                                                                                                                                                                             |
| `POST /webhooks/whatsapp`                          | Meta's webhook. Checks `X-Hub-Signature-256` against `WHATSAPP_APP_SECRET`, queues the payload and answers 200. 401 for a bad signature.                                                                                                                                                                                                 |
| `GET /healthz`, `GET /readyz`                      | Liveness, and readiness (Postgres and Redis, both critical by default).                                                                                                                                                                                                                                                                  |
| `GET /metrics` on `METRICS_PORT`                   | Prometheus. This port isn't part of the Service.                                                                                                                                                                                                                                                                                         |

In the cluster: `http://homelab.home.arpa:30085`, and inside it `http://communications.communications.svc.cluster.local`.

## Events

Events are POSTed to `EVENTS_URL` as JSON, signed with `EVENTS_SECRET`:

```
X-Communications-Timestamp: <unix seconds>
X-Communications-Signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<body>">
```

The receiver should check the signature in constant time and refuse timestamps more than 5 minutes off. `src/events/signing.ts` (`verifySigned`) is the reference implementation. Any answer other than 2xx is retried with backoff: 10 attempts over about 40 minutes. Each event has an `id` that stays the same across redeliveries, so the receiver can drop duplicates.

| `type`             | `data`                                                                                                                                                                                            |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `message.received` | `message`, plus `replyTo: {messageId, metadata}` when it answers one of the service's messages. For a quick reply that's the template it came on, so the client knows which reservation is meant. |
| `message.status`   | `{messageId, status: sent\|delivered\|read\|failed, error, metadata}`. Statuses only move forward; one that arrives out of order is dropped.                                                      |
| `template.status`  | `{templateId, status, category, rejectionReason}`, sent when Meta approves, rejects, pauses, disables or recategorizes a template.                                                                |

When `EVENTS_URL` or `EVENTS_SECRET` is unset, events wait in their queue and are delivered once both are set.

## Queues

All queues are BullMQ on Redis, with key prefix `communications`. Workers run in every pod unless `WORKERS_ENABLED=false`.

| Queue         | Jobs                                                                                                                                                                                                                                                                                           |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `outbound`    | Sends one message. The job id is the message id, so a message is never queued twice. Up to 5 attempts with exponential backoff. A permanent Meta error (bad number, unapproved template, closed window) fails the message at once. Rate-limited to `OUTBOUND_RATE_PER_SECOND` across all pods. |
| `inbound`     | Applies one webhook payload: stores messages, statuses and template reviews. Every step is idempotent, since Meta may deliver the same payload twice.                                                                                                                                          |
| `events`      | Delivers one event to padel-admin.                                                                                                                                                                                                                                                             |
| `templates`   | Submits, edits and deletes templates in Meta. An hourly job asks Meta about templates still pending after 10 minutes, in case a webhook was missed.                                                                                                                                            |
| `maintenance` | Daily at 04:00, deletes messages older than `MESSAGE_RETENTION_DAYS`. Every 5 minutes, queues again any message still `queued` after 2 minutes; that happens when Redis failed right after the message was saved.                                                                              |

Meta has no idempotency key. If a pod dies after Meta accepted a message but before the message is marked sent, the retry sends it again.

Logs never contain message text or phone numbers, only ids.

## Configuration

Validated at startup (`src/config/env.ts`). An invalid value stops the pod and lists every problem.

| Variable                                                                         | Default                            |                                                                                                                       |
| -------------------------------------------------------------------------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `PORT`, `METRICS_PORT`                                                           | `3000`, `9464`                     |                                                                                                                       |
| `DATABASE_URL`                                                                   | unset                              | Postgres, through PgBouncer in the cluster.                                                                           |
| `DB_POOL_MAX`                                                                    | `5`                                |                                                                                                                       |
| `REDIS_URL`                                                                      | unset                              | Redis. DB 4 in the cluster, 5 for tests. The queues need `maxmemory-policy noeviction` (the platform's Redis has it). |
| `CRITICAL_DEPENDENCIES`                                                          | `postgres,redis`                   |                                                                                                                       |
| `API_KEY`                                                                        | unset                              | Bearer token for the tenants API. Unset means 503.                                                                    |
| `EVENTS_URL`, `EVENTS_SECRET`                                                    | unset                              | Where events go, and the key they're signed with.                                                                     |
| `WHATSAPP_ACCESS_TOKEN`                                                          | unset                              | Meta system user's token. Unset: sending answers 503.                                                                 |
| `WHATSAPP_APP_SECRET`                                                            | unset                              | The Meta app's secret, used to check the webhook's signature.                                                         |
| `WHATSAPP_VERIFY_TOKEN`                                                          | unset                              | Any string you choose, also entered in Meta for the handshake.                                                        |
| `META_GRAPH_URL`                                                                 | `https://graph.facebook.com/v23.0` |                                                                                                                       |
| `OUTBOUND_RATE_PER_SECOND`                                                       | `20`                               |                                                                                                                       |
| `MESSAGE_RETENTION_DAYS`                                                         | `365`                              |                                                                                                                       |
| `WORKERS_ENABLED`                                                                | `true`                             |                                                                                                                       |
| `OTEL_EXPORTER_OTLP_ENDPOINT`, `SHUTDOWN_TIMEOUT`, `SHUTDOWN_DRAIN`, `LOG_LEVEL` |                                    | As in deny-list.                                                                                                      |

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

## Development

Node 24. Postgres and Redis are the cluster's, reached through port-forwards; see the comments in the Makefile.

```sh
npm ci
make dev-setup      # once: the communications_test database
make -C .. tunnel   # the workspace's tunnel, in its own terminal
make test           # unit + e2e; the e2e tests use the cluster's test database, Redis DB 5, a fake Graph API and a fake events receiver
make migrate-local  # apply migrations to the real communications database
make run            # :3005, metrics :9468, events to padel-admin's make run
```

## Database and migrations

Prisma, as in deny-list: `prisma/schema.prisma`, then `make migration NAME=…` to create a migration, and the `communications-migrate` Job (an Argo CD PreSync hook) applies migrations before each deploy. Messages are filtered on `metadata` by containment (`@>`), which a GIN index serves.

## Deploy

Argo CD deploys `k8s/` from `main`; the Application lives in the [platform](https://github.com/c88lopez/platform) repo. Every merge to `main` that changes code is a release: CI bumps the patch version (the minor with the `release:minor` label) and pushes `ghcr.io/c88lopez/communications:x.y.z`. Argo CD Image Updater then commits the new tag to `k8s/kustomization.yaml`. Secrets aren't in Git: `make secrets` creates `communications-deps` from the `data` namespace's `communications-postgres-role`, `redis-secret`, `communications-keys` (shared with padel-admin, created by `make keys`) and `communications-whatsapp`.
