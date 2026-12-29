-- Per-user cloud files stored inline, deduplicated per user by SHA-256 digest.
CREATE TABLE "cloud_files" (
    "id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "mime" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "body" BYTEA NOT NULL,
    "digest" VARCHAR(64) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_used_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cloud_files_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "cloud_files_name_check" CHECK (char_length("name") > 0),
    CONSTRAINT "cloud_files_kind_check" CHECK ("kind" IN ('text', 'image')),
    CONSTRAINT "cloud_files_kind_mime_check" CHECK (
        ("kind" = 'text' AND "mime" = 'text/plain')
        OR ("kind" = 'image' AND "mime" IN ('image/png', 'image/jpeg', 'image/webp'))
    ),
    CONSTRAINT "cloud_files_size_bytes_check" CHECK ("size_bytes" >= 1 AND "size_bytes" <= 4194304),
    CONSTRAINT "cloud_files_body_size_check" CHECK ("size_bytes" = octet_length("body")),
    CONSTRAINT "cloud_files_digest_check" CHECK ("digest" ~ '^[0-9a-f]{64}$')
);

-- Same format as Prisma's @@unique / @@index SQL so schema and migration stay aligned.
CREATE UNIQUE INDEX "cloud_files_user_id_digest_key" ON "cloud_files"("user_id", "digest");
CREATE INDEX "cloud_files_user_id_created_at_id_idx" ON "cloud_files"("user_id", "created_at", "id");

ALTER TABLE "cloud_files" ADD CONSTRAINT "cloud_files_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
