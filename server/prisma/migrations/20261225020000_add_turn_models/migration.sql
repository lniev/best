-- NULL means the original, single-model binding. Avoid rewriting old histories.
BEGIN;

ALTER TABLE "conversations"
  ADD COLUMN "creation_model_id" UUID,
  ADD CONSTRAINT "conversations_creation_model_id_fkey"
    FOREIGN KEY ("creation_model_id") REFERENCES "ai_models"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "messages"
  ADD COLUMN "model_id" UUID,
  ADD CONSTRAINT "messages_model_id_fkey"
    FOREIGN KEY ("model_id") REFERENCES "ai_models"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "messages_assistant_model" CHECK ("model_id" IS NULL OR "role" = 'assistant');

ALTER TABLE "local_tasks"
  ADD COLUMN "model_id" UUID,
  ADD COLUMN "destination" CHAR(64),
  ADD CONSTRAINT "local_tasks_model_id_fkey"
    FOREIGN KEY ("model_id") REFERENCES "ai_models"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "local_tasks_model_binding" CHECK (
    ("model_id" IS NULL AND "destination" IS NULL) OR
    ("model_id" IS NOT NULL AND "destination" IS NOT NULL AND "destination" ~ '^[0-9a-f]{64}$')
  );

COMMIT;
