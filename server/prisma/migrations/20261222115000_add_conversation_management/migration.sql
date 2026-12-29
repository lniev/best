BEGIN;

ALTER TABLE "conversations"
    ADD COLUMN "pinned_at" TIMESTAMPTZ(3),
    ADD COLUMN "deleted_at" TIMESTAMPTZ(3);

-- Match the list cursor, including the ID tie-breaker in both groups.
CREATE INDEX "conversations_visible_order_idx" ON "conversations" (
    "user_id",
    ("pinned_at" IS NOT NULL) DESC,
    COALESCE("pinned_at", "updated_at") DESC,
    "id" DESC
) WHERE "deleted_at" IS NULL;

COMMIT;
