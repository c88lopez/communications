-- Telegram as a second channel. The contact and message id columns are
-- renamed, not recreated, so the log keeps its rows.

CREATE TYPE "channel" AS ENUM ('whatsapp', 'telegram');

ALTER TYPE "message_kind" ADD VALUE 'contact';

-- Senders: each channel's fields, only on its own senders.
ALTER TABLE "senders"
  ADD COLUMN "channel" "channel" NOT NULL DEFAULT 'whatsapp',
  ADD COLUMN "bot_id" TEXT,
  ADD COLUMN "bot_username" TEXT,
  ADD COLUMN "bot_token" TEXT,
  ADD COLUMN "update_offset" BIGINT NOT NULL DEFAULT 0,
  ALTER COLUMN "phone_number_id" DROP NOT NULL,
  ALTER COLUMN "waba_id" DROP NOT NULL,
  ALTER COLUMN "display_phone" DROP NOT NULL,
  ADD CONSTRAINT "senders_channel_fields" CHECK (
    CASE "channel"
      WHEN 'whatsapp' THEN "phone_number_id" IS NOT NULL
        AND "waba_id" IS NOT NULL AND "display_phone" IS NOT NULL
        AND "bot_id" IS NULL AND "bot_username" IS NULL AND "bot_token" IS NULL
      WHEN 'telegram' THEN "bot_id" IS NOT NULL
        AND "bot_username" IS NOT NULL AND "bot_token" IS NOT NULL
        AND "phone_number_id" IS NULL AND "waba_id" IS NULL
        AND "display_phone" IS NULL
    END
  );

CREATE UNIQUE INDEX "senders_bot_id_key" ON "senders"("bot_id");

-- Messages.
ALTER TABLE "messages"
  ADD COLUMN "channel" "channel" NOT NULL DEFAULT 'whatsapp',
  ADD COLUMN "buttons" JSONB NOT NULL DEFAULT '[]';
ALTER TABLE "messages" RENAME COLUMN "contact_phone" TO "contact_id";
ALTER TABLE "messages" RENAME COLUMN "wa_message_id" TO "external_id";
ALTER TABLE "messages" RENAME COLUMN "reply_to_wa_id" TO "reply_to_external_id";
ALTER INDEX "messages_tenant_id_contact_phone_created_at_idx"
  RENAME TO "messages_tenant_id_contact_id_created_at_idx";
ALTER INDEX "messages_wa_message_id_key" RENAME TO "messages_external_id_key";
