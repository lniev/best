BEGIN;

ALTER TABLE "ai_models"
    ADD COLUMN "is_translation_default" BOOLEAN NOT NULL DEFAULT false;

CREATE UNIQUE INDEX "ai_models_one_translation_default"
    ON "ai_models" ("is_translation_default") WHERE "is_translation_default";

-- Keep the selection independent of availability, grants and connection tests.
UPDATE "ai_models"
SET "is_translation_default" = true
WHERE "provider_id" = 'deepseek' AND "model_key" = 'deepseek-flash';

COMMIT;
