-- Images viewed by a local execution, attributed to a conversation message.
-- Composite foreign keys enforce user/conversation/message ownership.
CREATE TABLE "execution_images" (
    "id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "conversation_id" UUID NOT NULL,
    "message_id" UUID NOT NULL,
    "digest" VARCHAR(64) NOT NULL,
    "mime" VARCHAR(32) NOT NULL,
    "original" BYTEA NOT NULL,
    "thumbnail" BYTEA NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "execution_images_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "execution_images_mime_check" CHECK ("mime" IN ('image/png', 'image/jpeg', 'image/webp')),
    CONSTRAINT "execution_images_digest_check" CHECK ("digest" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "execution_images_original_size_check" CHECK (octet_length("original") BETWEEN 1 AND 8388608),
    CONSTRAINT "execution_images_thumbnail_size_check" CHECK (octet_length("thumbnail") BETWEEN 1 AND 524288),
    CONSTRAINT "execution_images_size_bytes_check" CHECK ("size_bytes" >= 1 AND "size_bytes" <= 8912896 AND "size_bytes" = octet_length("original") + octet_length("thumbnail")),

    CONSTRAINT "execution_images_user_id_conversation_id_fkey"
        FOREIGN KEY ("user_id", "conversation_id") REFERENCES "conversations"("user_id", "id")
        ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "execution_images_conversation_id_message_id_fkey"
        FOREIGN KEY ("conversation_id", "message_id") REFERENCES "messages"("conversation_id", "id")
        ON DELETE CASCADE ON UPDATE CASCADE
);

-- Same format as Prisma's @@unique / @@index SQL so schema and migration stay aligned.
CREATE UNIQUE INDEX "execution_images_message_id_digest_key" ON "execution_images"("message_id", "digest");
CREATE INDEX "execution_images_user_id_conversation_id_idx" ON "execution_images"("user_id", "conversation_id");
