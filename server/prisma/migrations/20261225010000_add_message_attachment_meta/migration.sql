-- Question labels and a digest of the authorized input only. The attachment
-- bodies live in the current request, never on a message or checkpoint.
ALTER TABLE "messages"
    ADD COLUMN "attachment_meta" JSONB,
    ADD CONSTRAINT "messages_user_attachment_meta" CHECK (
        attachment_meta IS NULL OR (
            role = 'user' AND requested_mcp IS NULL AND
            jsonb_typeof(attachment_meta) = 'object' AND
            attachment_meta ?& ARRAY['version', 'digest', 'names'] AND
            attachment_meta - 'version' - 'digest' - 'names' = '{}'::jsonb AND
            attachment_meta -> 'version' = '1'::jsonb AND
            jsonb_typeof(attachment_meta -> 'digest') = 'string' AND
            attachment_meta ->> 'digest' ~ '^[0-9a-f]{64}$' AND
            CASE WHEN jsonb_typeof(attachment_meta -> 'names') = 'array'
                THEN jsonb_array_length(attachment_meta -> 'names') BETWEEN 1 AND 10
                ELSE false
            END
        )
    );
