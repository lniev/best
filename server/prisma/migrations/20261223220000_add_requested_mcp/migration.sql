-- One immutable request per question, shared by all attempts. An independent
-- marker keeps an answer protected if its call or inherited proof goes missing.
ALTER TABLE "messages"
    ADD COLUMN "requested_mcp" JSONB,
    ADD COLUMN "mcp_history_hash" VARCHAR(64),
    ADD CONSTRAINT "messages_user_requested_mcp" CHECK (
        requested_mcp IS NULL OR (
            role = 'user' AND
            CASE WHEN jsonb_typeof(requested_mcp -> 'toolIds') = 'array'
                THEN jsonb_array_length(requested_mcp -> 'toolIds') BETWEEN 1 AND 16
                    AND requested_mcp - 'toolIds' = '{}'::jsonb
                ELSE false
            END
        )
    ),
    ADD CONSTRAINT "messages_assistant_mcp_history" CHECK (
        mcp_history_hash IS NULL OR (
            role = 'assistant' AND tool_history IS NOT NULL AND
            mcp_history_hash ~ '^[0-9a-f]{64}$'
        )
    );
