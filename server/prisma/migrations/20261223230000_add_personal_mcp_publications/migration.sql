BEGIN;

-- Preserve logical identifiers but never turn legacy operator grants into user consent.
ALTER TABLE "mcp_tools" ADD COLUMN "publication" JSONB;

UPDATE "mcp_tools" SET "enabled" = false, "grant_hash" = NULL
WHERE "enabled" OR "grant_hash" IS NOT NULL;

-- Fence discovery and approval requests that began before the migration.
UPDATE "mcp_connections"
SET "revision" = "revision" + 1, "protocol_version" = NULL, "updated_at" = CURRENT_TIMESTAMP
WHERE "deleted_at" IS NULL;

ALTER TABLE "mcp_tools" ADD CONSTRAINT "mcp_personal_publication" CHECK (
    enabled = (grant_hash IS NOT NULL)
    AND (NOT enabled OR publication IS NOT NULL)
    AND (publication IS NULL OR (
        jsonb_typeof(publication) = 'object'
        AND publication ?& ARRAY['wireName', 'definitionHash', 'declaration']
        AND publication - ARRAY['wireName', 'definitionHash', 'declaration'] = '{}'::jsonb
        AND jsonb_typeof(publication -> 'wireName') = 'string'
        AND jsonb_typeof(publication -> 'definitionHash') = 'string'
        AND publication ->> 'definitionHash' = definition_hash
        AND jsonb_typeof(publication -> 'declaration') = 'object'
    ))
);

COMMIT;
