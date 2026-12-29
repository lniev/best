-- Existing rows stay readable through the authenticated legacy projection.
-- A NULL version denotes a row without a persisted parts snapshot.
ALTER TABLE "messages"
  ADD COLUMN "parts" JSONB,
  ADD COLUMN "parts_version" SMALLINT,
  ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 0,
  ADD CONSTRAINT "messages_parts_shape" CHECK (
    (parts_version IS NULL AND parts IS NULL)
    OR (parts_version IS NOT NULL AND parts_version > 0
      AND parts IS NOT NULL AND jsonb_typeof(parts) = 'array')
  ),
  ADD CONSTRAINT "messages_revision_nonnegative" CHECK (revision >= 0);
