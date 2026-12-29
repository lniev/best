-- Cloud turns may surface up to CHAT_ACTIVITY_LIMITS.parts (160) ordered parts.
BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE "messages"
    DROP CONSTRAINT "messages_assistant_activities",
    ADD CONSTRAINT "messages_assistant_activities" CHECK (
        "activities" IS NULL OR (
            "role" = 'assistant' AND
            CASE WHEN jsonb_typeof("activities") = 'array'
                THEN jsonb_array_length("activities") BETWEEN 1 AND 160
                ELSE false
            END
        )
    );

COMMIT;
