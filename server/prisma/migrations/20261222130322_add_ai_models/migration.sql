BEGIN;

CREATE TYPE "AiModelScope" AS ENUM ('all', 'selected');
CREATE TYPE "AiModelTestStatus" AS ENUM ('untested', 'passed', 'failed');

CREATE TABLE "ai_models" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "provider_id" TEXT NOT NULL,
    "model_key" TEXT NOT NULL,
    "max_output_tokens" INTEGER,
    "scope" "AiModelScope" NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "pending_test_id" UUID,
    "last_test_status" "AiModelTestStatus" NOT NULL DEFAULT 'untested',
    "last_test_at" TIMESTAMPTZ(3),
    "last_test_latency_ms" INTEGER,
    "last_test_error" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ai_models_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ai_models_max_output_tokens_check" CHECK ("max_output_tokens" > 0),
    CONSTRAINT "ai_models_default_enabled_check" CHECK (NOT "is_default" OR "enabled"),
    CONSTRAINT "ai_models_test_check" CHECK (
        ("last_test_status" = 'untested' AND "last_test_at" IS NULL AND
            "last_test_latency_ms" IS NULL AND "last_test_error" IS NULL) OR
        ("last_test_status" <> 'untested' AND "last_test_at" IS NOT NULL AND
            "last_test_latency_ms" IS NOT NULL AND "last_test_latency_ms" >= 0 AND
            ("last_test_status" = 'failed') = ("last_test_error" IS NOT NULL))
    )
);

CREATE UNIQUE INDEX "ai_models_provider_id_model_key_key" ON "ai_models"("provider_id", "model_key");
CREATE UNIQUE INDEX "ai_models_one_default" ON "ai_models"("is_default") WHERE "is_default";

-- A switch clears the previous default first. Check the lower bound at commit.
CREATE FUNCTION "ensure_ai_model_default"() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM "ai_models" WHERE "is_default") THEN
        RAISE EXCEPTION 'A default model is required' USING ERRCODE = '23514';
    END IF;
    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER "ai_models_require_default"
    AFTER UPDATE OF "is_default" OR DELETE ON "ai_models"
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW WHEN (OLD."is_default")
    EXECUTE FUNCTION "ensure_ai_model_default"();

CREATE TABLE "ai_model_users" (
    "model_id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,

    CONSTRAINT "ai_model_users_pkey" PRIMARY KEY ("model_id", "user_id"),
    CONSTRAINT "ai_model_users_model_id_fkey" FOREIGN KEY ("model_id") REFERENCES "ai_models"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ai_model_users_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "ai_model_users_user_id_idx" ON "ai_model_users"("user_id");

-- Preserve the original route without inventing a successful connection test.
INSERT INTO "ai_models" ("id", "name", "provider_id", "model_key", "scope", "enabled", "is_default", "updated_at")
VALUES ('0dee9a4c-342d-4184-b906-f0e74aebb6e5', 'DeepSeek Flash', 'deepseek', 'deepseek-flash', 'all', true, true, CURRENT_TIMESTAMP);

-- A constant fills every historical row, including deleted conversations.
-- New rows must supply the model selected in the admission transaction.
ALTER TABLE "conversations"
    ADD COLUMN "model_id" UUID NOT NULL DEFAULT '0dee9a4c-342d-4184-b906-f0e74aebb6e5';
ALTER TABLE "conversations"
    ALTER COLUMN "model_id" DROP DEFAULT,
    ADD CONSTRAINT "conversations_model_id_fkey" FOREIGN KEY ("model_id") REFERENCES "ai_models"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

COMMIT;
