# The version deployed is the newTag in k8s/kustomization.yaml; VERSION
# defaults to it.
VERSION   ?= $(shell sed -n "s/^ *newTag: *//p" k8s/kustomization.yaml | head -1)
REGISTRY  := ghcr.io/c88lopez
NAMESPACE := communications
# Where Postgres and Redis run (the platform repo's manifests/data/).
DATA_NS   := data

.PHONY: dev-setup run test cover migrate-local migration image release keys secrets status logs restart

## --- local ---
# Local runs use the cluster's Postgres and Redis through `make tunnel` in the
# workspace's Makefile (one level up), with credentials read from their Secrets
# (each value is fetched once, and only by targets that use it). Override with
# the LOCAL_* variables.
#
#   run    the real communications database and Redis DB 4
#   test   communications_test and Redis DB 5
secret = $(shell kubectl -n $(DATA_NS) get secret $(1) -o jsonpath='{.data.$(2)}' 2>/dev/null | base64 -d)
# Percent-encoded: a password with @, / or : would otherwise break the URL.
uri    = $(shell jq -rn --arg v '$(1)' '$$v|@uri')
PG_PASS = $(eval PG_PASS := $(call uri,$(call secret,communications-postgres-role,password)))$(PG_PASS)
RD_PASS = $(eval RD_PASS := $(call uri,$(call secret,redis-secret,REDIS_PASSWORD)))$(RD_PASS)

# sslmode=disable: Postgres only accepts TLS 1.3, which Prisma's schema engine
# can't do on macOS (it uses the system's TLS, P1011 "bad protocol version").
# The port-forward is already encrypted up to the cluster.
LOCAL_DATABASE_URL      ?= postgres://communications:$(PG_PASS)@localhost:5433/communications?sslmode=disable
LOCAL_TEST_DATABASE_URL ?= postgres://communications:$(PG_PASS)@localhost:5433/communications_test?sslmode=disable
# Redis DB 0 and 1 are importer's, 2 and 3 deny-list's. Keys are under
# communications in any case.
LOCAL_REDIS_URL         ?= redis://:$(RD_PASS)@localhost:6380/4
LOCAL_TEST_REDIS_URL    ?= redis://:$(RD_PASS)@localhost:6380/5

dev-setup: ## once: create the test database in the cluster (needs the communications role from the platform repo)
	kubectl apply -f k8s/dev/

# Port 9468 for metrics: importer's run-api uses 9464 and deny-list's 9467
# locally. :3005, not 3000: padel-admin's dev server is on 3003 and others
# use 3000. EVENTS_URL is padel-admin's make run; the keys are the cluster's
# (make keys), so padel-admin's make run signs and checks with the same ones,
# and the bots' tokens in the real database open. Its workers share the
# cluster's Redis locks, so a bot is still polled by one process only.
# WHATSAPP_* come from your environment (see the README).
run: export DATABASE_URL = $(LOCAL_DATABASE_URL)
run: export REDIS_URL = $(LOCAL_REDIS_URL)
run: export PORT = 3005
run: export METRICS_PORT = 9468
run: export EVENTS_URL ?= http://default.localhost:3003/api/communications/events
run: export API_KEY = $(call secret,communications-keys,API_KEY)
run: export EVENTS_SECRET = $(call secret,communications-keys,EVENTS_SECRET)
run: export SENDER_TOKEN_KEY = $(call secret,communications-sender-key,SENDER_TOKEN_KEY)
run: ## run on your machine against the cluster (needs make tunnel): :3005, metrics on :9468
	npm run start:dev

test: export TEST_DATABASE_URL = $(LOCAL_TEST_DATABASE_URL)
test: export TEST_REDIS_URL = $(LOCAL_TEST_REDIS_URL)
test: ## unit and e2e tests, the e2e ones against the cluster's test database and Redis DB 5 (needs make tunnel)
	npm test
	npm run test:e2e

cover: export TEST_DATABASE_URL = $(LOCAL_TEST_DATABASE_URL)
cover: export TEST_REDIS_URL = $(LOCAL_TEST_REDIS_URL)
cover: ## the tests with coverage, in coverage/unit and coverage/e2e (needs make tunnel)
	npm run test:cov

# The real communications database, the one the cluster serves: in the cluster
# the migrate Job (k8s/jobs/migrate.yaml) does this on every sync. The tunnel
# forwards postgres-rw, so this goes straight to Postgres, as migrate needs.
migrate-local: export MIGRATE_DATABASE_URL = $(LOCAL_DATABASE_URL)
migrate-local: ## apply pending migrations to the real communications database (needs make tunnel)
	npx prisma migrate deploy

# Diffs the test database, brought up to date first, against
# prisma/schema.prisma, into a new migration. Review the SQL before
# committing it.
migration: export MIGRATE_DATABASE_URL = $(LOCAL_TEST_DATABASE_URL)
migration: ## after changing prisma/schema.prisma: make migration NAME=add_reason (needs make tunnel)
	@test -n "$(NAME)" || { echo "usage: make migration NAME=what_it_does"; exit 1; }
	npx prisma migrate deploy
	@dir=prisma/migrations/$$(date -u +%Y%m%d%H%M%S)_$(NAME); mkdir -p $$dir; \
	npx prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script > $$dir/migration.sql; \
	echo "wrote $$dir/migration.sql"

image: ## build the image locally to try it (CI builds the one the cluster uses)
	docker build -t $(REGISTRY)/communications:$(VERSION) .

## --- kubernetes ---
# Argo CD deploys it from there: Image Updater commits the new tag to
# k8s/kustomization.yaml, and Argo CD rolls it out.
release: ## tag a version: CI builds the image, Argo CD deploys it: make release VERSION=0.2.0
	git tag v$(VERSION)
	git push origin v$(VERSION)

# The keys padel-admin and this service share, in one Secret in the data
# namespace: API_KEY (padel-admin's COMMUNICATIONS_API_KEY) and EVENTS_SECRET
# (its COMMUNICATIONS_EVENTS_SECRET). Whichever repo runs make secrets first
# creates it; both read it, so the two can't drift. Never replaced: a new
# value would break the other side until its make secrets ran again.
#
# SENDER_TOKEN_KEY, which encrypts the Telegram bots' tokens, is this
# service's alone, in communications-sender-key. Never replaced either: the
# stored tokens would no longer open, and every bot would have to be
# registered again.
keys: ## create the communications-keys and communications-sender-key Secrets if they don't exist
	@kubectl -n $(DATA_NS) get secret communications-keys >/dev/null 2>&1 || { \
	  echo "kubectl -n $(DATA_NS) create secret generic communications-keys (API_KEY, EVENTS_SECRET)"; \
	  kubectl -n $(DATA_NS) create secret generic communications-keys \
	    --from-literal=API_KEY="$$(openssl rand -hex 32)" \
	    --from-literal=EVENTS_SECRET="$$(openssl rand -hex 32)" >/dev/null; }
	@kubectl -n $(DATA_NS) get secret communications-sender-key >/dev/null 2>&1 || { \
	  echo "kubectl -n $(DATA_NS) create secret generic communications-sender-key (SENDER_TOKEN_KEY)"; \
	  kubectl -n $(DATA_NS) create secret generic communications-sender-key \
	    --from-literal=SENDER_TOKEN_KEY="$$(openssl rand -base64 32)" >/dev/null; }

# DATABASE_URL goes through PgBouncer (postgres-pooler-rw, in the platform
# repo's manifests/data/postgres.yaml), not straight to Postgres; see
# deny-list's Makefile for the connection budget. MIGRATE_DATABASE_URL goes
# straight to postgres-rw, for the migrate Job.
#
# The Meta app's credentials (WHATSAPP_ACCESS_TOKEN, WHATSAPP_APP_SECRET,
# WHATSAPP_VERIFY_TOKEN) come from the communications-whatsapp Secret in the
# data namespace, created by hand (see the README); without it nothing is
# sent and the webhook answers 503.
#
# --server-side: a client-side `kubectl apply` would keep a plain-text copy of
# the values in the last-applied-configuration annotation.
# --force-conflicts: this target owns the Secret, so a changed value replaces
# the old one. The namespace is Argo CD's: only create it if it doesn't exist
# yet (before the first sync).
# @: make expands the passwords into the command before echoing it, so without
# it they'd be printed in plain text.
secrets: keys ## create or update the service's Secret from the data namespace's Secrets
	kubectl get namespace $(NAMESPACE) >/dev/null 2>&1 || kubectl apply -f k8s/00-namespace.yaml
	@kubectl -n $(DATA_NS) get secret communications-whatsapp >/dev/null 2>&1 \
	  || echo "no communications-whatsapp Secret: nothing will be sent until it exists (see the README)"
	@echo "kubectl -n $(NAMESPACE) create secret generic communications-deps (DATABASE_URL, MIGRATE_DATABASE_URL, REDIS_URL, API_KEY, EVENTS_SECRET, SENDER_TOKEN_KEY, WHATSAPP_*)"
	@kubectl -n $(NAMESPACE) create secret generic communications-deps \
	  --from-literal=DATABASE_URL="postgres://communications:$(PG_PASS)@postgres-pooler-rw.$(DATA_NS).svc.cluster.local:5432/communications" \
	  --from-literal=MIGRATE_DATABASE_URL="postgres://communications:$(PG_PASS)@postgres-rw.$(DATA_NS).svc.cluster.local:5432/communications" \
	  --from-literal=REDIS_URL="redis://:$(RD_PASS)@redis.$(DATA_NS).svc.cluster.local:6379/4" \
	  --from-literal=API_KEY="$(call secret,communications-keys,API_KEY)" \
	  --from-literal=EVENTS_SECRET="$(call secret,communications-keys,EVENTS_SECRET)" \
	  --from-literal=SENDER_TOKEN_KEY="$(call secret,communications-sender-key,SENDER_TOKEN_KEY)" \
	  --from-literal=WHATSAPP_ACCESS_TOKEN="$(call secret,communications-whatsapp,WHATSAPP_ACCESS_TOKEN)" \
	  --from-literal=WHATSAPP_APP_SECRET="$(call secret,communications-whatsapp,WHATSAPP_APP_SECRET)" \
	  --from-literal=WHATSAPP_VERIFY_TOKEN="$(call secret,communications-whatsapp,WHATSAPP_VERIFY_TOKEN)" \
	  --dry-run=client -o yaml | kubectl apply --server-side --force-conflicts -f -

status: ## show everything running in the namespace
	kubectl -n $(NAMESPACE) get all,configmap -o wide

logs: ## stream the pods' logs
	kubectl -n $(NAMESPACE) logs -l app=communications -f --prefix

restart: ## recreate the pods (e.g. after changing the ConfigMap or Secret)
	kubectl -n $(NAMESPACE) rollout restart deployment/communications
	kubectl -n $(NAMESPACE) rollout status deployment/communications
