BEGIN;

-- The existing immutable rows retain their original instructions. An object
-- revision has only its index and verified file manifest in PostgreSQL.
ALTER TABLE "skill_versions"
    ALTER COLUMN "instructions" DROP NOT NULL,
    ADD COLUMN "package_metadata" JSONB,
    ADD COLUMN "storage_manifest" JSONB,
    ADD CONSTRAINT "skill_versions_content_source" CHECK (
        ("instructions" IS NOT NULL AND "package_metadata" IS NULL AND "storage_manifest" IS NULL)
        OR ("instructions" IS NULL AND "package_metadata" IS NOT NULL AND "storage_manifest" IS NOT NULL
            AND jsonb_typeof("package_metadata") = 'object'
            AND jsonb_typeof("storage_manifest") = 'object')
    );

-- Only assistant attempts can carry read-tool provenance. Existing plain chat stays NULL.
ALTER TABLE "messages"
    ADD COLUMN "tool_history" JSONB,
    ADD CONSTRAINT "messages_assistant_tool_history" CHECK (
        "tool_history" IS NULL OR ("role" = 'assistant' AND jsonb_typeof("tool_history") = 'object')
    );

COMMIT;
