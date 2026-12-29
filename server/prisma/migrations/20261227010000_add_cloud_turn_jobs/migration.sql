-- Cloud turn job state for resumable assistant turns.
-- Stores execution bookkeeping only: no question, attachments, credentials,
-- or model reasoning are held in this table. Ownership is validated through
-- the referenced message; no separate user foreign key is added here.
CREATE TABLE "cloud_turn_jobs" (
    "assistant_id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "session_id" UUID NOT NULL,
    "conversation_id" UUID NOT NULL,
    "owner_id" UUID NOT NULL,
    "lease_until" TIMESTAMPTZ(3) NOT NULL,
    "deadline_at" TIMESTAMPTZ(3) NOT NULL,
    "stop_requested" BOOLEAN NOT NULL DEFAULT false,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "phase" TEXT NOT NULL,
    "reference" JSONB NOT NULL,
    "previous_assistant_id" UUID,
    "calls" INTEGER NOT NULL DEFAULT 0,
    "tokens" INTEGER NOT NULL DEFAULT 0,
    "bytes" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "cloud_turn_jobs_pkey" PRIMARY KEY ("assistant_id"),
    CONSTRAINT "cloud_turn_jobs_phase_check" CHECK ("phase" IN ('model', 'tools')),
    CONSTRAINT "cloud_turn_jobs_attempts_check" CHECK ("attempts" >= 0),
    CONSTRAINT "cloud_turn_jobs_calls_check" CHECK ("calls" >= 0),
    CONSTRAINT "cloud_turn_jobs_tokens_check" CHECK ("tokens" >= 0),
    CONSTRAINT "cloud_turn_jobs_bytes_check" CHECK ("bytes" >= 0)
);

-- Same format as Prisma's @@index SQL so schema and migration stay aligned.
CREATE INDEX "cloud_turn_jobs_lease_until_idx" ON "cloud_turn_jobs"("lease_until");
CREATE INDEX "cloud_turn_jobs_user_id_idx" ON "cloud_turn_jobs"("user_id");

ALTER TABLE "cloud_turn_jobs" ADD CONSTRAINT "cloud_turn_jobs_assistant_id_fkey" FOREIGN KEY ("assistant_id") REFERENCES "messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;
