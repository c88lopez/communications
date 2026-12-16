-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "template_category" AS ENUM ('marketing', 'utility');

-- CreateEnum
CREATE TYPE "template_status" AS ENUM ('pending', 'approved', 'rejected', 'paused', 'disabled');

-- CreateEnum
CREATE TYPE "direction" AS ENUM ('in', 'out');

-- CreateEnum
CREATE TYPE "message_kind" AS ENUM ('text', 'template', 'button_reply', 'unsupported');

-- CreateEnum
CREATE TYPE "message_status" AS ENUM ('queued', 'sent', 'delivered', 'read', 'failed', 'received');

-- CreateTable
CREATE TABLE "senders" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "phone_number_id" TEXT NOT NULL,
    "waba_id" TEXT NOT NULL,
    "display_phone" TEXT NOT NULL,
    "label" TEXT NOT NULL DEFAULT '',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "senders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "templates" (
    "id" UUID NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "waba_id" TEXT NOT NULL,
    "meta_name" TEXT NOT NULL,
    "language" TEXT NOT NULL,
    "category" "template_category" NOT NULL,
    "body" TEXT NOT NULL,
    "examples" TEXT[],
    "buttons" TEXT[],
    "meta_id" TEXT,
    "status" "template_status" NOT NULL DEFAULT 'pending',
    "rejection_reason" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "templates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "messages" (
    "id" UUID NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "sender_id" TEXT NOT NULL,
    "direction" "direction" NOT NULL,
    "contact_phone" TEXT NOT NULL,
    "contact_name" TEXT,
    "kind" "message_kind" NOT NULL,
    "body" TEXT NOT NULL,
    "template_id" UUID,
    "variables" TEXT[],
    "button_payloads" TEXT[],
    "button_payload" TEXT,
    "reply_to_wa_id" TEXT,
    "wa_message_id" TEXT,
    "status" "message_status" NOT NULL,
    "error" TEXT,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "idempotency_key" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sent_at" TIMESTAMPTZ(3),
    "delivered_at" TIMESTAMPTZ(3),
    "read_at" TIMESTAMPTZ(3),
    "failed_at" TIMESTAMPTZ(3),

    CONSTRAINT "messages_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "senders_phone_number_id_key" ON "senders"("phone_number_id");

-- CreateIndex
CREATE INDEX "senders_tenant_id_idx" ON "senders"("tenant_id");

-- CreateIndex
CREATE UNIQUE INDEX "templates_meta_id_key" ON "templates"("meta_id");

-- CreateIndex
CREATE INDEX "templates_tenant_id_idx" ON "templates"("tenant_id");

-- CreateIndex
CREATE INDEX "templates_status_idx" ON "templates"("status");

-- CreateIndex
CREATE UNIQUE INDEX "templates_waba_id_meta_name_language_key" ON "templates"("waba_id", "meta_name", "language");

-- CreateIndex
CREATE UNIQUE INDEX "messages_wa_message_id_key" ON "messages"("wa_message_id");

-- CreateIndex
CREATE INDEX "messages_tenant_id_created_at_id_idx" ON "messages"("tenant_id", "created_at" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "messages_tenant_id_contact_phone_created_at_idx" ON "messages"("tenant_id", "contact_phone", "created_at" DESC);

-- CreateIndex
CREATE INDEX "messages_metadata_idx" ON "messages" USING GIN ("metadata" jsonb_path_ops);

-- CreateIndex
CREATE INDEX "messages_status_created_at_idx" ON "messages"("status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "messages_tenant_id_idempotency_key_key" ON "messages"("tenant_id", "idempotency_key");

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_sender_id_fkey" FOREIGN KEY ("sender_id") REFERENCES "senders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_template_id_fkey" FOREIGN KEY ("template_id") REFERENCES "templates"("id") ON DELETE SET NULL ON UPDATE CASCADE;

