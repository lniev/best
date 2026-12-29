-- The ordered display snapshot is independent of model state and tool grants.
-- Existing messages and plain answers have no activities.
ALTER TABLE "messages"
    ADD COLUMN "activities" JSONB,
    ADD CONSTRAINT "messages_assistant_activities" CHECK (
        "activities" IS NULL OR (
            "role" = 'assistant' AND
            CASE WHEN jsonb_typeof("activities") = 'array'
                THEN jsonb_array_length("activities") BETWEEN 1 AND 32
                ELSE false
            END
        )
    );
