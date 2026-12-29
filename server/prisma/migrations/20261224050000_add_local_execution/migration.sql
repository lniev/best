BEGIN;
-- CreateEnum
CREATE TYPE "LocalTaskState" AS ENUM ('running', 'completed', 'cancelled', 'interrupted', 'failed');

-- CreateTable
CREATE TABLE "local_devices" (
    "user_id" INTEGER NOT NULL,
    "id" UUID NOT NULL,
    "secret_hash" CHAR(64) NOT NULL,
    "revoked_at" TIMESTAMPTZ(3),

    CONSTRAINT "local_devices_pkey" PRIMARY KEY ("user_id","id")
);

-- CreateTable
CREATE TABLE "local_conversations" (
    "id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "device_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "model_id" UUID NOT NULL,
    "destination" CHAR(64) NOT NULL,

    CONSTRAINT "local_conversations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "local_tasks" (
    "id" UUID NOT NULL,
    "conversation_id" UUID NOT NULL,
    "session_id" UUID NOT NULL,
    "state" "LocalTaskState" NOT NULL DEFAULT 'running',
    "step" INTEGER NOT NULL DEFAULT 0,
    "pending" BOOLEAN NOT NULL DEFAULT false,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "local_tasks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "local_conversations_user_id_device_id_idx" ON "local_conversations"("user_id", "device_id");

-- CreateIndex
CREATE INDEX "local_conversations_model_id_idx" ON "local_conversations"("model_id");

-- CreateIndex
CREATE INDEX "local_tasks_conversation_id_state_idx" ON "local_tasks"("conversation_id", "state");

-- CreateIndex
CREATE INDEX "local_tasks_session_id_idx" ON "local_tasks"("session_id");

-- AddForeignKey
ALTER TABLE "local_devices" ADD CONSTRAINT "local_devices_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "local_conversations" ADD CONSTRAINT "local_conversations_user_id_device_id_fkey" FOREIGN KEY ("user_id", "device_id") REFERENCES "local_devices"("user_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "local_conversations" ADD CONSTRAINT "local_conversations_model_id_fkey" FOREIGN KEY ("model_id") REFERENCES "ai_models"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "local_tasks" ADD CONSTRAINT "local_tasks_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "local_conversations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "local_tasks" ADD CONSTRAINT "local_tasks_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "auth_sessions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Guard against concurrent reservations even if another writer omits a lock.
CREATE UNIQUE INDEX "local_tasks_one_running_per_conversation"
    ON "local_tasks" ("conversation_id") WHERE "state" = 'running';
ALTER TABLE "local_tasks" ADD CONSTRAINT "local_tasks_valid_step"
    CHECK ("step" >= 0 AND (NOT "pending" OR ("state" = 'running' AND "step" > 0)));
COMMIT;
