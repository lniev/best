CREATE TABLE "conversation_summaries" (
    "user_id" INTEGER NOT NULL,
    "conversation_id" UUID NOT NULL,
    "model_id" UUID NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "coverage" JSONB NOT NULL,
    "summary" JSONB NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "conversation_summaries_pkey" PRIMARY KEY ("user_id", "conversation_id", "model_id"),
    CONSTRAINT "conversation_summaries_user_id_conversation_id_fkey"
      FOREIGN KEY ("user_id", "conversation_id") REFERENCES "conversations" ("user_id", "id")
      ON DELETE CASCADE ON UPDATE CASCADE
);
