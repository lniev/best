-- Attachment metadata for a question: labels, a digest of the authorized
-- input, and (in v2) the ordered file references of the request. Raw
-- attachment bodies never enter this column. v1 and v2 rows keep a strict
-- JSON key whitelist, required keys and types, and matching label/id lengths.
BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Composite foreign keys need exact unique indexes on the referenced columns.
-- messages already has one from @@unique([conversationId, id]); the other two
-- are added here. The index names match Prisma's naming for the @@unique
-- entries on Conversation and CloudFile.
CREATE UNIQUE INDEX "conversations_user_id_id_key" ON "conversations" ("user_id", "id");
CREATE UNIQUE INDEX "cloud_files_user_id_id_key" ON "cloud_files" ("user_id", "id");

CREATE TABLE "message_files" (
    "user_id"         INTEGER NOT NULL,
    "conversation_id" UUID    NOT NULL,
    "message_id"      UUID    NOT NULL,
    "file_id"         UUID    NOT NULL,
    "position"        INTEGER NOT NULL,

    CONSTRAINT "message_files_pkey" PRIMARY KEY ("message_id", "position"),
    CONSTRAINT "message_files_position_check" CHECK ("position" BETWEEN 0 AND 9),

    CONSTRAINT "message_files_user_id_conversation_id_fkey"
        FOREIGN KEY ("user_id", "conversation_id") REFERENCES "conversations"("user_id", "id")
        ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "message_files_conversation_id_message_id_fkey"
        FOREIGN KEY ("conversation_id", "message_id") REFERENCES "messages"("conversation_id", "id")
        ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "message_files_user_id_file_id_fkey"
        FOREIGN KEY ("user_id", "file_id") REFERENCES "cloud_files"("user_id", "id")
        ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "message_files_user_id_file_id_idx" ON "message_files" ("user_id", "file_id");
CREATE INDEX "message_files_conversation_id_message_id_idx" ON "message_files" ("conversation_id", "message_id");

ALTER TABLE "messages"
    DROP CONSTRAINT "messages_user_attachment_meta",
    ADD CONSTRAINT "messages_user_attachment_meta" CHECK (
        attachment_meta IS NULL OR (
            -- CHECK constraints cannot contain subqueries (PostgreSQL forbids
            -- NOT EXISTS / jsonb_array_elements in a CHECK); jsonpath is the
            -- equivalent element-wise test.
            role = 'user' AND requested_mcp IS NULL AND
            jsonb_typeof(attachment_meta) = 'object' AND
            CASE
                -- v1: every expected key is present with the expected type,
                -- nothing else is present.
                WHEN (attachment_meta -> 'version') = '1'::jsonb THEN (
                    attachment_meta ?& ARRAY['version', 'digest', 'names'] AND
                    attachment_meta - 'version' - 'digest' - 'names' = '{}'::jsonb AND
                    jsonb_typeof(attachment_meta -> 'digest') = 'string' AND
                    attachment_meta ->> 'digest' ~ '^[0-9a-f]{64}$' AND
                    CASE WHEN jsonb_typeof(attachment_meta -> 'names') = 'array'
                        THEN jsonb_array_length(attachment_meta -> 'names') BETWEEN 1 AND 10
                            AND jsonb_array_length(jsonb_path_query_array(attachment_meta, '$.names[*] ? (@.type() <> "string")')) = 0
                        ELSE false
                    END
                )
                -- v2: fileIds binds one concrete stored file to each label;
                -- requestDigest is optional but must be a sha256 hex string.
                WHEN (attachment_meta -> 'version') = '2'::jsonb THEN (
                    attachment_meta ?& ARRAY['version', 'digest', 'names', 'fileIds'] AND
                    attachment_meta - 'version' - 'digest' - 'names' - 'fileIds' - 'requestDigest' = '{}'::jsonb AND
                    jsonb_typeof(attachment_meta -> 'digest') = 'string' AND
                    attachment_meta ->> 'digest' ~ '^[0-9a-f]{64}$' AND
                    CASE WHEN jsonb_typeof(attachment_meta -> 'names') = 'array'
                        THEN jsonb_array_length(attachment_meta -> 'names') BETWEEN 1 AND 10
                            AND jsonb_array_length(jsonb_path_query_array(attachment_meta, '$.names[*] ? (@.type() <> "string")')) = 0
                        ELSE false
                    END AND
                    CASE WHEN jsonb_typeof(attachment_meta -> 'fileIds') = 'array'
                        THEN jsonb_array_length(attachment_meta -> 'fileIds') BETWEEN 1 AND 10
                            AND jsonb_array_length(attachment_meta -> 'fileIds')
                                = jsonb_array_length(attachment_meta -> 'names') AND
                            jsonb_array_length(jsonb_path_query_array(attachment_meta, '$.fileIds[*] ? (@.type() <> "string")')) = 0 AND
                            jsonb_array_length(jsonb_path_query_array(attachment_meta, '$.fileIds[*] ? (@.type() == "string" && !(@ like_regex "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$" flag "i"))')) = 0
                        ELSE false
                    END AND
                    CASE WHEN (attachment_meta ? 'requestDigest')
                        THEN jsonb_typeof(attachment_meta -> 'requestDigest') = 'string' AND
                            attachment_meta ->> 'requestDigest' ~ '^[0-9a-f]{64}$'
                        ELSE true
                    END
                )
                ELSE false
            END
        )
    );

COMMIT;
